import socket, subprocess, sys, time, os, re
S = sys.argv[1]  # work dir: disk.qcow2, vars.fd; writes serial-firstboot.log
q = subprocess.Popen(['qemu-system-aarch64','-M','virt','-accel','hvf','-cpu','host','-smp','2','-m','1024','-nographic','-no-reboot',
  '-drive','if=pflash,format=raw,readonly=on,file=/opt/homebrew/share/qemu/edk2-aarch64-code.fd',
  '-drive','if=pflash,format=raw,file='+S+'/vars.fd',
  '-drive','if=virtio,format=qcow2,file='+S+'/disk.qcow2','-netdev','user,id=n0','-device','virtio-net-pci,netdev=n0',
  '-serial','tcp:127.0.0.1:4555,server=on,wait=off','-monitor','none'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for _ in range(50):
    try:
        c = socket.create_connection(('127.0.0.1', 4555)); break
    except OSError: time.sleep(0.2)
c.settimeout(1)
buf = b''; log = open(S + '/serial-firstboot.log', 'wb')
def read_until(pat, t):
    global buf
    end = time.time() + t
    while time.time() < end:
        try:
            d = c.recv(4096)
            if d: buf += d; log.write(d); log.flush()
        except socket.timeout: pass
        if re.search(pat, buf): return True
    return False
def send(s): c.sendall(s.encode() + b'\r')
ok = read_until(rb'login: $', 240); print('login prompt:', ok)
m = re.findall(rb'\n([\w-]+) login: ', buf); print('host at prompt:', m[-1].decode() if m else None)
send('craigtest'); read_until(rb'Password: ', 20); send('Passw0rd!')
print('logged in:', read_until(rb'\$ $', 20))
buf = b''
send('echo ==; hostname; id; doas cat /root/wdk-marker /var/log/wdk-firstboot.log; echo inittab-wdk=$(grep -c wdk /etc/inittab); ls /etc/wdk /etc/local.d 2>&1; rc-status default | grep -c started; echo ==END')
read_until(rb'password: ', 15); send('Passw0rd!')
read_until(rb'inittab-wdk=[0-9][\s\S]*==END', 30)
print(buf.decode(errors='replace').replace('\r',''))
send('doas poweroff'); read_until(rb'Password|\(craigtest@', 5); send('Passw0rd!')
try: q.wait(60)
except Exception: q.kill()
