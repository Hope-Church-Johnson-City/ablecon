#!/usr/bin/env python3
"""Set a prepped song session's instrument clip gains so Main peaks at -6 dB (Hope Church rules).

usage: set_levels.py "<song session .als>" [--target -6] [--dry-run]

Rules (from Jeremy, Nov 2026):
 - Measured on the Main mix of the instrument tracks that are ON. Guide and click are never
   measured and never changed. Loudest point = sample peak.
 - Normal case: one even clip-gain change on every instrument clip (on AND off tracks), so the
   loudest point hits the target. Existing clip-gain differences are kept (changes are relative).
 - If one track alone is responsible for 3 dB or more of the peak (taking it out drops the peak
   by >= 3 dB), it is a "loud part" (a second one counts if it then drops the peak >= 2 dB):
     all other instruments together -> target - 0.5 dB,
     loud parts turned down (same amount) until the whole Main hits the target.
 - Needs ffmpeg only for .m4a/.mp3 stems.
"""
import sys,os,gzip,math,wave,subprocess,argparse
import numpy as np, xml.etree.ElementTree as ET

def read(p):
    if p.lower().endswith('.wav'):
        try:
            w=wave.open(p); sw=w.getsampwidth(); ch=w.getnchannels(); fr=w.readframes(w.getnframes())
            if sw==2: a=np.frombuffer(fr,'<i2').astype(np.float32)/32768
            elif sw==3:
                b=np.frombuffer(fr,np.uint8).reshape(-1,3)
                a=((b[:,0].astype(np.int32)|(b[:,1].astype(np.int32)<<8)|(b[:,2].astype(np.int32)<<16))<<8>>8).astype(np.float32)/8388608
            else: raise wave.Error
            a=a.reshape(-1,ch); return np.repeat(a,2,1) if ch==1 else a
        except wave.Error: pass
    raw=subprocess.run(['ffmpeg','-v','error','-i',p,'-f','f32le','-ac','2','-ar','44100','-'],capture_output=True,check=True).stdout
    return np.frombuffer(raw,'<f4').reshape(-1,2)

def pk(x):
    m=0.0; step=1<<20
    for i in range(0,len(x),step): m=max(m,float(np.abs(x[i:i+step]).max()))
    return 20*np.log10(m+1e-12)
def name(t): return t.find('Name/EffectiveName').get('Value')
SKIP={'guide','click track'}

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('als'); ap.add_argument('--target',type=float,default=-6.0); ap.add_argument('--dry-run',action='store_true')
    a=ap.parse_args(); root_dir=os.path.dirname(a.als)
    r=ET.fromstring(gzip.open(a.als).read()); tracks=[t for t in r.find('LiveSet/Tracks') if t.tag=='AudioTrack' and name(t).lower() not in SKIP]
    on={}
    for t in tracks:
        if t.find('DeviceChain/Mixer/Speaker/Manual').get('Value')!='true': continue
        vol=float(t.find('DeviceChain/Mixer/Volume/Manual').get('Value')); acc=None
        for c in t.iter('AudioClip'):
            if c.find('Disabled') is not None and c.find('Disabled').get('Value')=='true': continue
            x=read(os.path.join(root_dir,c.find('SampleRef/FileRef/RelativePath').get('Value')))*float(c.find('SampleVolume').get('Value'))*vol
            acc=x.astype(np.float32) if acc is None else (acc[:min(len(acc),len(x))]+x[:min(len(acc),len(x))])
        if acc is not None: on[name(t)]=acc
    n=min(len(v) for v in on.values()); on={k:v[:n] for k,v in on.items()}
    full=np.zeros_like(next(iter(on.values())))
    for v in on.values(): full+=v
    P=pk(full)
    print(f'measured {len(on)} tracks that are on: {", ".join(on)}')
    print(f'current loudest point on Main: {P:.2f} dB')
    # loud-part detection
    loud=[]; rest=full.copy(); cur=P
    while len(loud)<3 and len(on)-len(loud)>=3:      # always leave at least 2 'other' tracks
        cands=[(pk(rest-on[k]),k) for k in on if k not in loud]
        if not cands: break
        newpk,k=min(cands); drop=cur-newpk
        if drop >= (3.0 if not loud else 2.0): loud.append(k); rest=rest-on[k]; cur=newpk
        else: break
    gains={}
    if not loud:
        g=math.floor((a.target-P)*10+1e-9)/10        # round so we land at or just under the target
        if pk(full*10**(g/20))>a.target+0.005: g-=0.1
        g=round(g,1)
        for t in tracks: gains[name(t)]=g
        print(f'no single track causes the peak -> even change {g:+.1f} dB on all {len(tracks)} instrument tracks')
        final=pk(full*10**(g/20))
    else:
        others=sum(v for k,v in on.items() if k not in loud); L=sum(on[k] for k in loud)
        go=round(a.target-0.5-pk(others),1)
        lo,hi=-60.0,24.0
        for _ in range(60):
            mid=(lo+hi)/2
            if pk(others*10**(go/20)+L*10**(mid/20))>a.target: hi=mid
            else: lo=mid
        gl=math.floor(lo*10)/10
        for t in tracks: gains[name(t)]=gl if name(t) in loud else go
        print(f'loud parts: {", ".join(loud)} -> others {go:+.1f} dB (peak {a.target-0.5:.1f}), loud parts {gl:+.1f} dB')
        final=pk(others*10**(go/20)+L*10**(gl/20))
    print(f'new loudest point on Main: {final:.2f} dB')
    if a.dry_run: print('(dry run - nothing changed)'); return
    for t in tracks:
        f=10**(gains[name(t)]/20)
        for c in t.iter('AudioClip'):
            sv=c.find('SampleVolume'); sv.set('Value',repr(float(float(sv.get('Value'))*f)))
    with gzip.open(a.als,'wb') as o: o.write(b'<?xml version="1.0" encoding="UTF-8"?>\n'+ET.tostring(r,encoding='unicode').encode())
    print('saved', a.als)

if __name__=='__main__': main()
