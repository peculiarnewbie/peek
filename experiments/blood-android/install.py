"""Install an APK over adb and approve the phone's own prompt, if that prompt names the app:

    install.py APK "App label"
"""
import subprocess,re,sys,time
adb=lambda *a:subprocess.run(["adb","-d",*a],capture_output=True,text=True).stdout
adb("shell","input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
p=subprocess.Popen(["adb","-d","install","--no-incremental","-r",sys.argv[1]],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
end=time.time()+25
while p.poll() is None and time.time()<end:
    x=adb("shell","uiautomator dump /sdcard/i.xml >/dev/null 2>&1; cat /sdcard/i.xml; rm -f /sdcard/i.xml")
    nodes=re.findall(r'<node [^>]*?text="([^"]*)"[^>]*?package="([^"]*)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"',x)
    texts=[n[0] for n in nodes if n[0]]
    print(sorted({n[1] for n in nodes}),texts,flush=True)
    b=[n for n in nodes if re.fullmatch(r"Install( \(\d+\))?|Install anyway",n[0]) and "miui" in n[1]]
    if b and any(sys.argv[2] in t for t in texts):
        _,_,l,t,r,m=b[-1]
        adb("shell",f"input tap {(int(l)+int(r))//2} {(int(t)+int(m))//2}"); print("tapped",b[-1])
    time.sleep(.4)
print(p.communicate()[0])
