#!/usr/bin/env python3
"""Prep a MultiTracks session the Hope Church way.
usage: prep_session.py <reference_prepped.als> <song_folder> [--out NAME]
"""
import sys, os, gzip, copy, re, struct, shutil, argparse
import xml.etree.ElementTree as ET

OFF_RE = re.compile(r'^(drums( \(live\))?|drums \d|bass( \d)?|synth bass( \d)?|ag( \d)?|ag group|keys group|electric piano|piano( \d)?|bgvs( \d)?( fx)?( \d)?|choir( \d)?|vox fx( \d)?|vox chop( \d)?|alto( \d)?|tenor( \d)?|soprano( \d)?|baritone( \d)?)$', re.I)
COLOR = {'Guide':13}
def color_for(name):
    n=name.lower()
    if n in ('guide',): return 13
    if n.startswith(('drums','perc','loop','toms','claps','shaker','tamb','sus cym','aux drums')): return 14
    if n.startswith(('bass','synth bass')): return 2
    if n.startswith(('ag','eg')): return 9
    if n.startswith(('bgvs','choir','vox','alto','tenor','soprano','baritone','oohs')): return 17
    return 19   # keys / piano / synth / strings / fx

def wav_info(p):
    with open(p,'rb') as f:
        d=f.read(1<<16)
    sr=ch=bits=None; i=12; size=None
    while i < len(d)-8:
        cid=d[i:i+4]; sz=struct.unpack('<I',d[i+4:i+8])[0]
        if cid==b'fmt ':
            _,ch,sr,_,_,bits=struct.unpack('<HHIIHH',d[i+8:i+24])
        if cid==b'data':
            size=sz; break
        i+=8+sz+(sz&1)
    if size is None or size==0xFFFFFFFF:
        size=os.path.getsize(p)-(i+8)
    return sr, size//(ch*bits//8)

def name_of(t): return t.find('Name/EffectiveName').get('Value')
def setv(e,path,v):
    x=e.find(path); x.set('Value',str(v))

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('ref'); ap.add_argument('song'); ap.add_argument('--out')
    a=ap.parse_args()
    song=a.song.rstrip('/')
    src=ET.fromstring(gzip.open(os.path.join(song,'MultiTrack.als')).read()).find('LiveSet')
    ref_root=ET.fromstring(gzip.open(a.ref).read()); ref=ref_root.find('LiveSet')
    ref_song=os.path.dirname(os.path.abspath(a.ref))

    # ---- song facts from the MultiTracks file
    mt=src.find('MasterTrack') if src.find('MasterTrack') is not None else src.find('MainTrack')
    tev=[(float(x.get('Time')),float(x.get('Value'))) for x in next(mt.iter('Tempo')).iter() if x.tag.endswith('Event')]
    tempo=tev[0][1]
    pts=[(0.0,tempo)]+[(max(0.0,t),v) for t,v in tev[1:]]   # piecewise-linear bpm over beats
    def seg_secs(b0,v0,b1,v1):
        import math
        if b1<=b0: return 0.0
        if abs(v1-v0)<1e-9: return (b1-b0)*60.0/v0
        k=(v1-v0)/(b1-b0); return 60.0/k*math.log(v1/v0)
    def beat_to_sec(b):
        s_=0.0
        for (b0,v0),(b1,v1) in zip(pts,pts[1:]+[(1e12,pts[-1][1])]):
            if b<=b0: break
            e=min(b,b1); ve=v0+(v1-v0)*(e-b0)/(b1-b0) if b1<1e12 and b1>b0 else v0
            s_+=seg_secs(b0,v0,e,ve)
        return s_
    def sec_to_beat(sec):
        lo,hi=0.0,1e5
        for _ in range(200):
            mid=(lo+hi)/2
            if beat_to_sec(mid)<sec: lo=mid
            else: hi=mid
        return (lo+hi)/2
    ts_events=[(x.get('Time'),x.get('Value')) for x in next(mt.iter('TimeSignature')).iter() if x.tag.endswith('Event')]
    import math as _m
    def ts_dec(v):
        v=int(v); den=2**(v//99); return (v%99)+1, den
    tsd=[(max(0.0,float(t)),)+ts_dec(v) for t,v in ts_events]
    meter=tsd[0][1:]
    if meter==(6,8):
        if any(x[1:]!=(6,8) for x in tsd): sys.exit(f'STOP: 6/8 song with meter changes {tsd} - needs a manual look')
    elif meter!=(4,4) or any(d!=4 for _,_,d in tsd):
        sys.exit(f'STOP: song is not in 4/4 or 6/8 {tsd} - needs a manual look')
    def bar_starts(end):
        out=[]; b=0.0; i=0
        while b<end-1e-9:
            while i+1<len(tsd) and tsd[i+1][0]<=b+1e-9: i+=1
            out.append(b); b+=tsd[i][1]*4.0/tsd[i][2]
        return out
    locs=sorted(((float(l.find('Time').get('Value')),l.find('Name').get('Value')) for l in src.findall('Locators/Locators/Locator')))
    atracks=[t for t in src.find('Tracks') if t.tag=='AudioTrack' and name_of(t)!='Click Track']
    clip0=next(atracks[0].iter('AudioClip'))
    is_warped = clip0.find('IsWarped').get('Value')=='true'
    secs=float(clip0.find('CurrentEnd').get('Value'))
    if is_warped and len(tev)>1: sys.exit('STOP: pre-warped clips with tempo changes - needs a manual look')
    L = secs if is_warped else sec_to_beat(secs)
    marker_beats=sorted(set([b for b,_ in pts if 0<b<L]))
    Lr=round(L)
    named=[(t,n) for t,n in locs if n.strip()]
    ending=[t for t,n in named if n.strip().lower().startswith('ending')]
    click_end = ending[-1] if ending else Lr

    # ---- ids
    nextp=[int(ref.find('NextPointeeId').get('Value'))]
    def newp():
        v=nextp[0]; nextp[0]+=1; return v
    def renumber(el):
        for e in el.iter():
            if e.get('Id') is not None and (e.tag in('AutomationTarget','Pointee','ModulationTarget') or e.tag.endswith('ModulationTarget')):
                e.set('Id',str(newp()))

    tracks=ref.find('Tracks')
    tl=list(tracks)
    sections=[t for t in tl if name_of(t)=='Sections'][0]
    click=[t for t in tl if name_of(t)=='Click Foundations'][0]
    proto=[t for t in tl if t.tag=='AudioTrack' and name_of(t)=='Guide'][0]
    maxtid=max(int(t.get('Id')) for t in tl)
    for t in tl:
        if t.tag=='AudioTrack': tracks.remove(t)

    # ---- audio tracks
    report=[]
    for k,st in enumerate(atracks):
        n=name_of(st); sc=next(st.iter('AudioClip'))
        fname=sc.find('SampleRef/FileRef/Name').get('Value')
        wav=os.path.join(song,'MultiTracks',fname)
        sr,frames=wav_info(wav)
        t=copy.deepcopy(proto); renumber(t)
        t.set('Id',str(maxtid+1+k))
        setv(t,'Name/EffectiveName',n); setv(t,'Name/UserName',n)
        col=color_for(n); setv(t,'Color',col)
        on = not OFF_RE.match(n)
        setv(t,'DeviceChain/Mixer/Speaker/Manual','true' if on else 'false')
        c=next(t.iter('AudioClip'))
        setv(c,'Name',n); setv(c,'Color',col)
        for p in ['CurrentEnd','Loop/LoopEnd','Loop/OutMarker','Loop/HiddenLoopEnd']: setv(c,p,repr(L))
        setv(c,'ScrollerTimePreserver/RightTime',repr(secs if not is_warped else L*60/tempo))
        fr=c.find('SampleRef/FileRef')
        setv(fr,'RelativePath','MultiTracks/'+fname)
        setv(fr,'Path',os.path.join(DEVICE_SONG,'MultiTracks',fname))
        setv(fr,'OriginalFileSize',os.path.getsize(wav)); setv(fr,'OriginalCrc',0)
        setv(c,'SampleRef/LastModDate',int(os.path.getmtime(wav)))
        setv(c,'SampleRef/DefaultDuration',frames); setv(c,'SampleRef/DefaultSampleRate',sr)
        wm=list(c.find('WarpMarkers'))
        if is_warped:
            # keep the multitracks own markers
            c.find('WarpMarkers').clear()
            for i,w in enumerate(sc.iter('WarpMarker')):
                ET.SubElement(c.find('WarpMarkers'),'WarpMarker',Id=str(i+2),SecTime=w.get('SecTime'),BeatTime=w.get('BeatTime'))
        else:
            wml=c.find('WarpMarkers'); wml.clear()
            mb=[0.0]+marker_beats if marker_beats else [0.0,0.03125]
            if marker_beats: mb.append(L)
            for i,b in enumerate(mb):
                ET.SubElement(wml,'WarpMarker',Id=str(i+2),SecTime=repr(beat_to_sec(b)),BeatTime=repr(b))
        tracks.append(t)
        report.append((n,'ON' if on else 'off',fname,sr))

    # ---- sections track
    sc_clips=list(sections.iter('MidiClip')); proto_c=sc_clips[1] if len(sc_clips)>1 else sc_clips[0]
    events=sections.find('DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events')
    for c in list(events): events.remove(c)
    for i,(t0,n) in enumerate(named):
        t1 = next((t for t,_ in locs if t>t0), Lr); t1=min(t1,Lr)
        if t1<=t0: continue
        c=copy.deepcopy(proto_c); c.set('Id',str(i)); c.set('Time',repr(t0))
        setv(c,'CurrentStart',repr(t0)); setv(c,'CurrentEnd',repr(t1))
        setv(c,'Loop/LoopStart','0'); setv(c,'Loop/LoopEnd',Lr); setv(c,'Loop/StartRelative',repr(t0)); setv(c,'Loop/OutMarker',Lr)
        setv(c,'ScrollerTimePreserver/LeftTime',repr(t0)); setv(c,'ScrollerTimePreserver/RightTime',repr(t1))
        setv(c,'Name',n)
        events.append(c)

    # ---- click foundations
    cc=next(click.iter('MidiClip'))
    for p in ['CurrentEnd','Loop/LoopEnd','Loop/OutMarker','Loop/HiddenLoopEnd','ScrollerTimePreserver/RightTime']: setv(cc,p,Lr)
    if meter==(6,8): step,acc=(0.5,1.5)
    else: step,acc = (0.5,2.0) if tempo<=82 else (1.0,4.0)
    def set_ts(clip):
        for x in clip.iter('RemoteableTimeSignature'):
            x.find('Numerator').set('Value',str(meter[0])); x.find('Denominator').set('Value',str(meter[1]))
    set_ts(cc)
    for c_ in sections.iter('MidiClip'): set_ts(c_)
    kts=cc.find('Notes/KeyTracks'); kproto={kt.find('MidiKey').get('Value'):kt for kt in kts}
    for kt in kts:
        for n in list(kt.find('Notes')): kt.find('Notes').remove(n)
    bars=bar_starts(click_end)
    nid=1; x=0.0
    while x < click_end - 1e-9:
        if step==0.5:
            bs=max([b for b in bars if b<=x+1e-9] or [0.0]); r_=(x-bs)/acc
            key='60' if abs(r_-round(r_))<1e-9 else '61'
        else: key='60' if any(abs(x-b)<1e-9 for b in bars) else '61'
        ET.SubElement(kproto[key].find('Notes'),'MidiNoteEvent',Time=('%g'%x),Duration='0.25',Velocity='100',OffVelocity='64',NoteId=str(nid))
        nid+=1; x+=step
    setv(cc,'Notes/NoteIdGenerator/NextId',nid)

    # ---- main track: tempo + 4/4, no meter changes
    main=ref.find('MainTrack'); mx=main.find('DeviceChain/Mixer')
    setv(mx,'Tempo/Manual',repr(tempo) if tempo!=int(tempo) else int(tempo)); setv(mx,'TimeSignature/Manual',ts_events[0][1])
    tsid=mx.find('TimeSignature/AutomationTarget').get('Id'); teid=mx.find('Tempo/AutomationTarget').get('Id')
    for env in main.iter('AutomationEnvelope'):
        pid=env.find('EnvelopeTarget/PointeeId').get('Value'); ev=env.find('Automation/Events')
        first=list(ev)[0]
        for e in list(ev)[1:]: ev.remove(e)
        if pid==tsid:
            first.set('Value',ts_events[0][1])
            for i,(t,v) in enumerate(ts_events[1:]):
                ET.SubElement(ev,'EnumEvent',Id=str(i+1),Time=('%g'%float(t)),Value=v)
        if pid==teid:
            first.set('Value',('%g'%tempo))
            for i,(t,v) in enumerate(tev[1:]):
                ET.SubElement(ev,'FloatEvent',Id=str(first.get('Id') and int(first.get('Id'))+1+i or i+1),Time=('%.17g'%t),Value=('%.9g'%v))

    # ---- locators
    lw=ref.find('Locators/Locators'); lp=copy.deepcopy(lw[0])
    for l in list(lw): lw.remove(l)
    for i,(t0,n) in enumerate(locs):
        l=copy.deepcopy(lp); l.set('Id',str(i)); setv(l,'Time',('%g'%t0)); setv(l,'Name',n); lw.append(l)

    # ---- transport / selection
    setv(ref,'Transport/LoopStart',0); setv(ref,'Transport/LoopLength',Lr); setv(ref,'Transport/CurrentTime',0)
    setv(ref,'TimeSelection/AnchorTime',0); setv(ref,'TimeSelection/OtherTime',repr(L))
    ref.find('NextPointeeId').set('Value',str(nextp[0]))

    # ---- repoint click samples to this song's own Samples folder
    xml=ET.tostring(ref_root,encoding='unicode')
    from xml.sax.saxutils import escape as _esc
    _q={'"':'&quot;'}
    xml=xml.replace(_esc(REF_DEVICE_SONG+'/Samples/',_q),_esc(DEVICE_SONG+'/Samples/',_q))
    out=a.out or 'out.als'
    with gzip.open(out,'wb') as f:
        f.write(b'<?xml version="1.0" encoding="UTF-8"?>\n'+xml.encode('utf-8'))
    print('tempo map',tev,'markers',marker_beats,'\ntempo',tempo,'len(beats)',L,'click',('eighths' if step==0.5 else 'quarters'),'until',click_end)
    print('sections',[n for _,n in named])
    for r in report: print('  ',r)
    print('NextPointeeId',nextp[0])

if __name__=='__main__':
    DEVICE_SONG=os.environ['DEVICE_SONG']; REF_DEVICE_SONG=os.environ['REF_DEVICE_SONG']
    main()
