#!/usr/bin/env bash
# Environment check for YDLidar-SDK build/install
echo "=== user ==="
whoami
if sudo -n true 2>/dev/null; then
  echo "SUDO_NOPASSWD=yes"
else
  echo "SUDO_NOPASSWD=no"
fi

echo "=== existing ydlidar install in /usr/local ==="
ls /usr/local/include 2>/dev/null | grep -i ydlidar
ls /usr/local/lib 2>/dev/null | grep -i ydlidar

echo "=== USB serial devices ==="
ls -l /dev/ttyUSB* /dev/ttyACM* 2>/dev/null || echo "(none)"

echo "=== udev rules (ydlidar) ==="
ls /etc/udev/rules.d/ 2>/dev/null | grep -i ydlidar || echo "(none)"

echo "=== tools ==="
for t in swig pkg-config cmake g++ make; do
  if command -v "$t" >/dev/null 2>&1; then
    echo "$t: $(command -v "$t")"
  else
    echo "$t: MISSING"
  fi
done
