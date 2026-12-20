from pathlib import Path
import unittest


PACKAGE_DIR = Path(__file__).resolve().parents[1]


class ImageToLcdLaunchTests(unittest.TestCase):
    def test_standalone_camera_preview_is_mirrored_by_default(self):
        source = (PACKAGE_DIR / "launch" / "image_to_lcd.launch.py").read_text(
            encoding="utf-8"
        )

        self.assertIn(
            "LaunchConfiguration('flip_horizontal', default='true')",
            source,
        )
        self.assertIn(
            "DeclareLaunchArgument('flip_horizontal', default_value='true')",
            source,
        )
        self.assertIn("'flip_horizontal': flip_horizontal", source)


if __name__ == "__main__":
    unittest.main()
