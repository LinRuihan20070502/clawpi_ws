#!/usr/bin/env python3
"""Read QMI8658 accelerometer, gyroscope, and temperature on Raspberry Pi."""

import argparse
import math
import time
from smbus2 import SMBus


QMI8658_ADDRESS_LOW = 0x6A
QMI8658_ADDRESS_HIGH = 0x6B

WHO_AM_I = 0x00
CTRL1 = 0x02
CTRL2 = 0x03
CTRL3 = 0x04
CTRL7 = 0x08
STATUS0 = 0x2E
TIMESTAMP_L = 0x30
TEMP_L = 0x33
AX_L = 0x35

ENABLE_ACCEL = 0x01
ENABLE_GYRO = 0x02

ACCEL_RANGE_8G = 0x02
GYRO_RANGE_256DPS = 0x04
ODR_1000HZ = 0x03

ONE_G = 9.807


def int16_from_lsb_msb(lsb, msb):
    value = (msb << 8) | lsb
    if value & 0x8000:
        value -= 0x10000
    return value


class QMI8658:
    def __init__(self, bus_number=1, address=None):
        self.bus = SMBus(bus_number)
        self.address = address
        self.accel_lsb_div = 4096.0
        self.gyro_lsb_div = 128.0

    def close(self):
        self.bus.close()

    def read_u8(self, reg):
        return self.bus.read_byte_data(self.address, reg)

    def write_u8(self, reg, value):
        self.bus.write_byte_data(self.address, reg, value)

    def read_block(self, reg, length):
        return self.bus.read_i2c_block_data(self.address, reg, length)

    def detect(self):
        candidates = [self.address] if self.address is not None else [
            QMI8658_ADDRESS_LOW,
            QMI8658_ADDRESS_HIGH,
        ]
        for address in candidates:
            self.address = address
            try:
                if self.read_u8(WHO_AM_I) == 0x05:
                    return address
            except OSError:
                pass
        raise RuntimeError("QMI8658 not found at 0x6a or 0x6b")

    def begin(self):
        self.detect()

        self.write_u8(CTRL1, 0x60)
        self.set_accel_range_8g_odr_1000hz()
        self.set_gyro_range_256dps_odr_1000hz()
        self.write_u8(CTRL7, ENABLE_ACCEL | ENABLE_GYRO)
        time.sleep(0.05)

    def set_accel_range_8g_odr_1000hz(self):
        self.accel_lsb_div = 4096.0
        self.write_u8(CTRL2, (ACCEL_RANGE_8G << 4) | ODR_1000HZ)

    def set_gyro_range_256dps_odr_1000hz(self):
        self.gyro_lsb_div = 128.0
        self.write_u8(CTRL3, (GYRO_RANGE_256DPS << 4) | ODR_1000HZ)

    def data_ready(self):
        return bool(self.read_u8(STATUS0) & 0x03)

    def read_temperature_c(self):
        data = self.read_block(TEMP_L, 2)
        raw = int16_from_lsb_msb(data[0], data[1])
        return raw / 256.0

    def read(self):
        timestamp_data = self.read_block(TIMESTAMP_L, 3)
        timestamp = timestamp_data[0] | (timestamp_data[1] << 8) | (timestamp_data[2] << 16)

        data = self.read_block(AX_L, 12)
        raw_ax = int16_from_lsb_msb(data[0], data[1])
        raw_ay = int16_from_lsb_msb(data[2], data[3])
        raw_az = int16_from_lsb_msb(data[4], data[5])
        raw_gx = int16_from_lsb_msb(data[6], data[7])
        raw_gy = int16_from_lsb_msb(data[8], data[9])
        raw_gz = int16_from_lsb_msb(data[10], data[11])

        accel_mg = (
            raw_ax * 1000.0 / self.accel_lsb_div,
            raw_ay * 1000.0 / self.accel_lsb_div,
            raw_az * 1000.0 / self.accel_lsb_div,
        )
        accel_mps2 = tuple(value * ONE_G / 1000.0 for value in accel_mg)
        gyro_dps = (
            raw_gx / self.gyro_lsb_div,
            raw_gy / self.gyro_lsb_div,
            raw_gz / self.gyro_lsb_div,
        )
        gyro_rads = tuple(value * math.pi / 180.0 for value in gyro_dps)

        return {
            "timestamp": timestamp,
            "accel_mg": accel_mg,
            "accel_mps2": accel_mps2,
            "gyro_dps": gyro_dps,
            "gyro_rads": gyro_rads,
            "temperature_c": self.read_temperature_c(),
        }


def parse_args():
    parser = argparse.ArgumentParser(description="Read QMI8658 data on Raspberry Pi I2C.")
    parser.add_argument("--bus", type=int, default=1, help="I2C bus number, default: 1")
    parser.add_argument("--address", type=lambda x: int(x, 0), help="I2C address, for example 0x6a")
    parser.add_argument("--interval", type=float, default=0.2, help="Read interval in seconds")
    parser.add_argument("--count", type=int, default=0, help="Number of samples, 0 means forever")
    return parser.parse_args()


def main():
    args = parse_args()
    imu = QMI8658(bus_number=args.bus, address=args.address)
    try:
        imu.begin()
        print(f"QMI8658 found at 0x{imu.address:02x} on /dev/i2c-{args.bus}")
        print("Press Ctrl+C to stop.")
        imu.read()
        time.sleep(args.interval)

        samples = 0
        while args.count == 0 or samples < args.count:
            sample = imu.read()
            ax, ay, az = sample["accel_mg"]
            gx, gy, gz = sample["gyro_dps"]
            print(
                f"ACC(mg) x={ax:9.3f} y={ay:9.3f} z={az:9.3f} | "
                f"GYR(dps) x={gx:9.3f} y={gy:9.3f} z={gz:9.3f} | "
                f"TEMP={sample['temperature_c']:6.2f} C | "
                f"ts={sample['timestamp']}"
            )
            samples += 1
            time.sleep(args.interval)
    except KeyboardInterrupt:
        print()
    finally:
        imu.close()


if __name__ == "__main__":
    main()
