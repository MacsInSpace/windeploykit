#!/bin/bash
# Alpine task sequence, end to end, in an arm64 VM (Homebrew qemu, hvf - Apple Silicon).
#
#   ./scripts/test-alpine-install-qemu.sh
#
# Fetches the newest Alpine arm64 netboot files (~300 MB, once) and builds a test
# sequence's overlay with the real lib, serves both on :8099 with a stand-in for the
# imaging-log endpoint, boots the VM with the kernel line the PXE menu generates (UEFI,
# direct kernel load in place of iPXE), lets the unattended install run onto a scratch
# disk, then boots that disk and checks the first-boot step, the hostname, the user's
# login and doas, and that the installer left nothing behind. ~3 minutes on an M-series.
# First run 2026-11-19: install 80 s, every check passed.
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
H="$REPO/scripts/alpine-qemu"
W="${TMPDIR:-/tmp}/wdk-alpine-qemu"
mkdir -p "$W/www/linux/alpine" "$W/www/TaskSequences/alpine"
command -v qemu-system-aarch64 >/dev/null || { echo "FAIL: qemu-system-aarch64 not on PATH (brew install qemu)"; exit 1; }
FETCH=-Fetch; [ -f "$W/www/linux/alpine/arm64/manifest.json" ] && FETCH=
pwsh -NoProfile -File "$H/gen.ps1" -Root "$REPO" -Out "$W/www" $FETCH | tail -1
rm -f "$W/reports.log"* "$W/serial-"*.log
python3 -I "$H/serve.py" "$W/www" 8099 "$W/reports.log" & SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
qemu-img create -f qcow2 "$W/disk.qcow2" 4G >/dev/null
cp /opt/homebrew/share/qemu/edk2-arm-vars.fd "$W/vars.fd"
VER=$(sed -n 's/.*"branch": *"\(v[0-9.]*\)".*/\1/p' "$W/www/linux/alpine/arm64/manifest.json")
B=http://10.0.2.2:8099
echo "installing (Alpine $VER)..."
timeout 900 qemu-system-aarch64 -M virt -accel hvf -cpu host -smp 2 -m 2048 -nographic -no-reboot \
  -drive if=pflash,format=raw,readonly=on,file=/opt/homebrew/share/qemu/edk2-aarch64-code.fd \
  -drive if=pflash,format=raw,file="$W/vars.fd" \
  -kernel "$W/www/linux/alpine/arm64/vmlinuz-lts" -initrd "$W/www/linux/alpine/arm64/initramfs-lts" \
  -append "console=ttyAMA0 ip=dhcp alpine_repo=http://dl-cdn.alpinelinux.org/alpine/$VER/main modloop=$B/linux/alpine/arm64/modloop-lts modules=loop,squashfs,sd-mod,usb-storage,nvme quiet apkovl=$B/TaskSequences/alpine/alpine-test.apkovl.tar.gz wdk_serial=QEMUTEST01 wdk_make=QEMU wdk_model=virt" \
  -drive if=virtio,format=qcow2,file="$W/disk.qcow2" -netdev user,id=n0 -device virtio-net-pci,netdev=n0 \
  > "$W/serial-install.log" 2>&1
grep -q "Done: Alpine installed" "$W/reports.log" || { echo "FAIL: install did not finish - see $W/reports.log and $W/serial-install.log"; exit 1; }
[ "$(grep -c 'running task sequence' "$W/reports.log")" = "1" ] || { echo "FAIL: the installer ran more than once"; exit 1; }
echo "installed; first boot..."
OUT=$(timeout 400 python3 -I "$H/firstboot.py" "$W")
fail=0
check() { if printf '%s' "$OUT" | grep -q "$2"; then echo "  [OK  ] $1"; else echo "  [FAIL] $1"; fail=1; fi; }
check "hostname from the sequence and the serial" '^wdk-QEMUTEST01$'
check "the user is in wheel" 'groups=10(wheel)'
check "doas with the sequence password; first-boot step ran" '^first-boot-ran$'
check "no installer line left in inittab" '^inittab-wdk=0$'
check "no /etc/wdk left on the disk" '/etc/wdk: No such file'
grep -q "First boot: done" "$W/reports.log" && echo "  [OK  ] first boot reported to the imaging log" || { echo "  [FAIL] first boot not reported"; fail=1; }
[ $fail = 0 ] && echo "alpine install: all checks passed" || { echo "alpine install: FAILED (logs in $W)"; exit 1; }
