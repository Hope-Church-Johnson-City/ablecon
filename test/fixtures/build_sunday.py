#!/usr/bin/env python3
"""Build a Hope Church Sunday session from prepped song sessions.

usage: build_sunday.py setlist.json [--no-copy] [--out DIR]

setlist.json:
{ "name": "Sunday 12 6 26",
  "template": "<path to Hope Multitracks Temp.als>",
  "group_reference": "<path to a finished Sunday .als (for the group-track layout)>",
  "songs": [ {"title": "Angels", "key": "F#", "after": "stop",           # or "flow"
              "session": "<path to the prepped song .als>"} , ... ] }

Rules (learned from Jeremy's Sundays 11/15, 11/22, 11/29):
 - Shared tracks from the template: Sections, Click Foundations, Guide.
 - Each song = folded group track (color 14) named after the song, holding its stems
   (Guide goes on the shared Guide track; click/sections clips go on the shared tracks).
 - Stems keep the song session's clip gain, on/off state and warp settings.
 - Stems are transposed (PitchCoarse) from the session key to the set key, shortest way
   (-6..+5); the Guide is never transposed.
 - after="flow": next song starts at this song's "Ending" marker; this song's stems keep
   playing under it, but its Guide / Click / Sections clips stop there.
 - after="stop": "STOP" marker at the end of the song; next song starts 2 bars after the
   next bar line.
 - Locator "<Title> (<Key>)" at each song start.
 - Tempo map: each song's own tempo (and its Take-Tempo changes) from its start.
 - Global time signature stays 4/4 (song click/section clips keep their own meter).
"""
import sys, os, re, gzip, copy, json, math, shutil, argparse
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape as _esc

NOTES = {'C':0,'B#':0,'C#':1,'Db':1,'D':2,'D#':3,'Eb':3,'E':4,'Fb':4,'F':5,'E#':5,'F#':6,'Gb':6,
         'G':7,'G#':8,'Ab':8,'A':9,'A#':10,'Bb':10,'B':11,'Cb':11}
def key_pc(k):
    k=k.strip(); minor=k.endswith('m') and k not in NOTES
    root=k[:-1] if minor else k
    if root not in NOTES: raise ValueError('unknown key '+k)
    return NOTES[root], minor
def shift(src, dst):
    a,am=key_pc(src); b,bm=key_pc(dst)
    if am!=bm: print(f'   ! key quality differs {src} -> {dst}; transposing by root only')
    d=(b-a)%12
    return d-12 if d>5 else d          # -6..+5  (6 -> -6, like Jeremy's Goodness Of God)

def name_of(t): return t.find('Name/EffectiveName').get('Value')
def setv(e,p,v): e.find(p).set('Value',str(v))
def fnum(x): return ('%.17g'%x)
def load(p): return ET.fromstring(gzip.open(p).read())
GLOBAL_ID=lambda e: e.get('Id') is not None and (e.tag in('AutomationTarget','Pointee','ModulationTarget') or e.tag.endswith('ModulationTarget'))
SEQ={'AudioTrack':'DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events',
     'MidiTrack':'DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events'}

def clips_of(t):
    ev=t.find(SEQ[t.tag]); return list(ev) if ev is not None else []

def song_info(song_root):
    ls=song_root.find('LiveSet')
    m=ls.find('MainTrack'); mx=m.find('DeviceChain/Mixer')
    tid=mx.find('Tempo/AutomationTarget').get('Id')
    tev=[]
    for env in m.iter('AutomationEnvelope'):
        if env.find('EnvelopeTarget/PointeeId').get('Value')==tid:
            tev=[(float(x.get('Time')),float(x.get('Value'))) for x in env.find('Automation/Events')]
    if not tev: tev=[(-63072000.0,float(mx.find('Tempo/Manual').get('Value')))]
    locs=sorted((float(l.find('Time').get('Value')),l.find('Name').get('Value')) for l in ls.findall('Locators/Locators/Locator'))
    tracks=list(ls.find('Tracks'))
    stems=[t for t in tracks if t.tag=='AudioTrack' and name_of(t).lower()!='guide']
    end=max(float(c.find('CurrentEnd').get('Value')) for t in stems for c in clips_of(t))
    ending=[t for t,n in locs if n.strip().lower().startswith('ending') and 0<t<end]
    ending_src='Ending marker'
    if not ending:   # fall back to where the click stops
        ck=[t for t in tracks if t.tag=='MidiTrack' and name_of(t)=='Click Foundations']
        nn=[float(x.get('Time')) for t in ck for c in clips_of(t) for x in c.iter('MidiNoteEvent')]
        if nn:
            step=min(b-a for a,b in zip(sorted(nn),sorted(nn)[1:]) if b>a) if len(nn)>1 else 1
            ending=[max(nn)+step]; ending_src='end of click'
    return dict(tempo=tev, locs=locs, tracks=tracks, end=end, ending=(ending[-1] if ending else None), ending_src=ending_src,
                nscenes=len(ls.findall('Scenes/Scene')))

def shift_clip(c, off, cut=None):
    """move an arrangement clip by off beats; optionally cut it at absolute time cut. returns None if gone."""
    t=float(c.get('Time'))+off; s=float(c.find('CurrentStart').get('Value'))+off; e=float(c.find('CurrentEnd').get('Value'))+off
    if cut is not None:
        if s>=cut-1e-9: return None
        e=min(e,cut)
    c.set('Time',fnum(t)); setv(c,'CurrentStart',fnum(s)); setv(c,'CurrentEnd',fnum(e))
    return c

def fix_slots(t, n):
    for lst in t.iter('ClipSlotList'):
        kids=list(lst)
        if not kids: continue
        while len(list(lst))>n: lst.remove(list(lst)[-1])
        while len(list(lst))<n:
            new=copy.deepcopy(list(lst)[-1]); new.set('Id',str(len(list(lst)))); lst.append(new)

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('setlist'); ap.add_argument('--no-copy',action='store_true'); ap.add_argument('--out')
    ap.add_argument('--device-root',default=os.environ.get('DEVICE_ROOT',''),help='path of the MultiTracks folder on the Mac')
    ap.add_argument('--local-root',default=os.environ.get('LOCAL_ROOT',''),help='same folder as seen by this script')
    a=ap.parse_args()
    S=json.load(open(a.setlist))
    L=lambda p: p.replace(a.device_root,a.local_root,1) if a.device_root and p.startswith(a.device_root) else p
    D=lambda p: p.replace(a.local_root,a.device_root,1) if a.local_root and p.startswith(a.local_root) else p
    name=S['name']
    proj_local=a.out or os.path.join(os.path.dirname(L(S['template'])), name+' Project')
    out_als=os.path.join(proj_local, name+'.als')
    if os.path.exists(out_als): sys.exit(f'STOP: {out_als} already exists - not overwriting')

    root=load(L(S['template'])); ls=root.find('LiveSet'); tracks=ls.find('Tracks')
    nscenes=len(ls.findall('Scenes/Scene'))
    gref=[t for t in load(L(S['group_reference'])).find('LiveSet/Tracks') if t.tag=='GroupTrack'][0]
    T={name_of(t):t for t in tracks}
    shared={k:T[k] for k in ('Sections','Click Foundations','Guide')}
    for t in shared.values():
        ev=t.find(SEQ[t.tag])
        for c in list(ev): ev.remove(c)
    nextp=[int(ls.find('NextPointeeId').get('Value'))]
    def renumber(el):
        for e in el.iter():
            if GLOBAL_ID(e): e.set('Id',str(nextp[0])); nextp[0]+=1
    track_id=[max(int(t.get('Id')) for t in tracks)+1]
    clip_ids={k:0 for k in shared}
    tempo=[]; locs=[]; report=[]; copies=[]   # (src_local, dst_name)
    used_names={}
    pos=0.0
    for i,song in enumerate(S['songs']):
        sp=L(song['session']); sr=load(sp); info=song_info(sr)
        sdir=os.path.dirname(sp)
        mk=re.search(r'-([A-G][b#]?m?)-[\d.]+bpm$',os.path.basename(sdir))      # MultiTracks folder key is the real one
        sess_key=song.get('session_key') or (mk.group(1) if mk else re.search(r'-([A-G][b#]?m?)-\d',os.path.basename(sp)).group(1))
        semis=shift(sess_key, song['key'])
        last=(i==len(S['songs'])-1)
        flow=(song.get('after','stop')=='flow') and not last
        if flow and info['ending'] is None: sys.exit(f"STOP: {song['title']} has no Ending marker to flow from")
        cut=pos+info['ending'] if flow else None       # where guide/click/sections stop
        # --- tempo
        base=info['tempo'][0][1]
        tempo.append((pos,base))
        for t_,v in info['tempo'][1:]:
            if t_<0: continue
            if cut is not None and pos+t_>=cut-1e-9: continue
            tempo.append((pos+t_,v))
        locs.append((pos,f"{song['title']} ({song['key']})"))
        # --- group track
        g=copy.deepcopy(gref); renumber(g); gid=str(track_id[0]); track_id[0]+=1
        g.set('Id',gid); setv(g,'Name/EffectiveName',song['title']); setv(g,'Name/UserName',song['title'])
        setv(g,'Color',14); setv(g,'TrackUnfolded','false'); fix_slots(g,nscenes)
        tracks.append(g)
        nstem=0
        for st in info['tracks']:
            n=name_of(st)
            if st.tag=='AudioTrack' and n.lower()=='guide':
                for c in clips_of(st):
                    c=shift_clip(copy.deepcopy(c),pos,cut)
                    if c is None: continue
                    c.set('Id',str(clip_ids['Guide'])); clip_ids['Guide']+=1
                    _retarget(c,sdir,copies,used_names,a,D,proj_local); shared['Guide'].find(SEQ['AudioTrack']).append(c)
                continue
            if st.tag=='MidiTrack' and n in ('Sections','Click Foundations'):
                for c in clips_of(st):
                    c=shift_clip(copy.deepcopy(c),pos,cut)
                    if c is None: continue
                    c.set('Id',str(clip_ids[n])); clip_ids[n]+=1
                    shared[n].find(SEQ['MidiTrack']).append(c)
                continue
            if st.tag!='AudioTrack': 
                report.append(f'   ! skipped {st.tag} "{n}" in {song["title"]}'); continue
            t=copy.deepcopy(st); renumber(t); t.set('Id',str(track_id[0])); track_id[0]+=1
            setv(t,'TrackGroupId',gid)
            r=t.find('DeviceChain/AudioOutputRouting'); setv(r,'Target','AudioOut/GroupTrack'); setv(r,'UpperDisplayString','Group'); setv(r,'LowerDisplayString','')
            for env in t.iter('AutomationEnvelope'):
                for x in env.find('Automation/Events'):
                    if float(x.get('Time'))>=0: x.set('Time',fnum(float(x.get('Time'))+pos))
            for c in clips_of(t):
                shift_clip(c,pos)
                c.find('PitchCoarse').set('Value',str(int(float(c.find('PitchCoarse').get('Value')))+semis))
                _retarget(c,sdir,copies,used_names,a,D,proj_local)
            fix_slots(t,nscenes); tracks.append(t); nstem+=1
        end=pos+info['end']
        if last and info['ending'] is not None:
            # keep the click going after the last song: a copy of its click starting where its click
            # stops (Ending marker), up to the copy's last click; final STOP goes there (Jeremy's Sundays)
            e=pos+info['ending']; ck=shared['Click Foundations'].find(SEQ['MidiTrack'])
            mine=[c for c in list(ck) if float(c.find('CurrentStart').get('Value'))>=pos-1e-9]
            for c in mine:
                if float(c.find('CurrentStart').get('Value'))>=e-1e-9: ck.remove(c)
                elif float(c.find('CurrentEnd').get('Value'))>e: setv(c,'CurrentEnd',fnum(e))
            notes_end=0.0
            for st in info['tracks']:
                if st.tag=='MidiTrack' and name_of(st)=='Click Foundations':
                    for c in clips_of(st):
                        nn=sorted(float(x.get('Time')) for x in c.iter('MidiNoteEvent'))
                        if not nn: continue
                        step=min([b-a for a,b in zip(nn,nn[1:]) if b>a] or [1.0])
                        rel0=float(c.find('Loop/StartRelative').get('Value')) if c.find('Loop/StartRelative') is not None else 0.0
                        c2=copy.deepcopy(c)
                        shift_clip(c2,e)
                        cend=float(c2.find('CurrentStart').get('Value'))+(nn[-1]+step-rel0)
                        if float(c2.find('CurrentEnd').get('Value'))>cend: setv(c2,'CurrentEnd',fnum(cend))
                        c2.set('Id',str(clip_ids['Click Foundations'])); clip_ids['Click Foundations']+=1
                        ck.append(c2); notes_end=max(notes_end,float(c2.find('CurrentEnd').get('Value')))
            if notes_end>end: end=notes_end; report.append(f'   + click continues after the last song until {fnum(end)}')
        report.append(f"{song['title']:34} {song['key']:>3}  from {os.path.basename(sp)}  shift {semis:+d}  {nstem} stems  "
                      f"{fnum(pos)}-{fnum(end)}  then {'FLOW at '+fnum(cut)+' ('+info['ending_src']+')' if flow else 'STOP'}")
        if flow: pos=cut
        else:
            locs.append((end,'STOP'))
            pos=math.ceil(end/4-1e-9)*4+8      # next bar line + 2 bars
    # --- main track tempo / meter
    mx=ls.find('MainTrack/DeviceChain/Mixer'); tid=mx.find('Tempo/AutomationTarget').get('Id'); tsid=mx.find('TimeSignature/AutomationTarget').get('Id')
    setv(mx,'Tempo/Manual','%g'%tempo[0][1]); setv(mx,'TimeSignature/Manual',201)
    for env in ls.find('MainTrack').iter('AutomationEnvelope'):
        pid=env.find('EnvelopeTarget/PointeeId').get('Value'); ev=env.find('Automation/Events'); first=list(ev)[0]
        for x in list(ev)[1:]: ev.remove(x)
        if pid==tsid: first.set('Value','201')
        if pid==tid:
            first.set('Value','%g'%tempo[0][1]); cur=tempo[0][1]; k=1
            for t_,v in tempo[1:]:
                if abs(v-cur)<1e-9: continue
                ET.SubElement(ev,'FloatEvent',Id=str(k),Time=fnum(t_),Value='%.9g'%cur); k+=1
                ET.SubElement(ev,'FloatEvent',Id=str(k),Time=fnum(t_),Value='%.9g'%v); k+=1; cur=v
    # --- locators
    lw=ls.find('Locators/Locators'); lp=copy.deepcopy(lw[0])
    for l in list(lw): lw.remove(l)
    for i,(t_,n) in enumerate(locs):
        l=copy.deepcopy(lp); l.set('Id',str(i)); setv(l,'Time',fnum(t_)); setv(l,'Name',n); lw.append(l)
    setv(ls,'Transport/LoopStart',0); setv(ls,'Transport/LoopLength',max(4,math.ceil(pos))); setv(ls,'Transport/CurrentTime',0)
    ls.find('NextPointeeId').set('Value',str(nextp[0]))
    # --- click sounds: copy Samples/Imported + Samples/Processed/Freeze into the project (like Collect All)
    os.makedirs(os.path.join(proj_local,'MultiTracks'),exist_ok=True); os.makedirs(os.path.join(proj_local,'Ableton Project Info'),exist_ok=True)
    ref_samples=os.path.join(os.path.dirname(L(S['group_reference'])),'Samples')
    missing=set(); ncopied=0
    for sr_ in root.iter('SampleRef'):
        fr=sr_.find('FileRef')
        if fr is None or fr.find('Path') is None: continue
        v=fr.find('Path').get('Value') or ''
        m=re.search(r'/Samples/((?:Imported|Processed/Freeze)/[^/]+)$',v)
        if not m or v.startswith(D(proj_local)): continue
        sub=m.group(1); src=os.path.join(ref_samples,sub); dst=os.path.join(proj_local,'Samples',sub)
        if not os.path.exists(src):
            alt=L(v)
            if os.path.exists(alt): src=alt
            else: missing.add(sub); continue
        if not os.path.exists(dst):
            os.makedirs(os.path.dirname(dst),exist_ok=True); shutil.copyfile(src,dst); ncopied+=1
            if os.path.exists(src+'.asd'): shutil.copyfile(src+'.asd',dst+'.asd')
        if fr.find('RelativePathType') is not None: setv(fr,'RelativePathType',3)
        if fr.find('RelativePath') is not None: setv(fr,'RelativePath','Samples/'+sub)
        setv(fr,'Path',D(dst))
    report.append(f'   click sounds: {ncopied} copied into Samples/' + (f'  ! not found: {sorted(missing)}' if missing else ''))
    # --- write
    xml=ET.tostring(root,encoding='unicode')
    with gzip.open(out_als,'wb') as f: f.write(b'<?xml version="1.0" encoding="UTF-8"?>\n'+xml.encode())
    with open(os.path.join(proj_local,'.stem_copies.json'),'w') as f: json.dump(copies,f)
    print('\n'.join(report)); print('wrote',out_als,' stems to copy:',len(copies))

def _retarget(c,sdir,copies,used,a,D,proj_local):
    fr=c.find('SampleRef/FileRef'); rel=fr.find('RelativePath').get('Value')
    src=os.path.normpath(os.path.join(sdir,rel))
    if a.no_copy:
        setv(fr,'Path',D(src)); return
    if src in used: dst=used[src]
    else:
        base,ext=os.path.splitext(os.path.basename(src)); dst=base+ext; k=1
        taken=set(used.values())
        while dst in taken: dst=f'{base}-{k}{ext}'; k+=1
        used[src]=dst; copies.append((src,dst))
    setv(fr,'RelativePath','MultiTracks/'+dst); setv(fr,'Path',D(os.path.join(proj_local,'MultiTracks',dst)))

if __name__=='__main__': main()
