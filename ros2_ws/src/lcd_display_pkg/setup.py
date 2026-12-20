import os
from glob import glob

from setuptools import find_packages, setup


package_name = 'lcd_display_pkg'

setup(
    name=package_name,
    version='0.0.0',
    packages=find_packages(exclude=['test']),
    data_files=[
        ('share/ament_index/resource_index/packages', ['resource/' + package_name]),
        ('share/' + package_name, ['package.xml']),
        (os.path.join('share', package_name, 'launch'), glob(os.path.join('launch', '*.*'))),
    ],
    install_requires=['setuptools'],
    zip_safe=True,
    maintainer='ubuntu',
    maintainer_email='1270161395@qq.com',
    description='LCD display bridge, camera forwarding, and emotion trigger nodes.',
    license='TODO: License declaration',
    tests_require=['pytest'],
    entry_points={
        'console_scripts': [
            'image_to_lcd = lcd_display_pkg.image_to_lcd:main',
            'emotion_to_lcd = lcd_display_pkg.emotion_to_lcd:main',
            'lcd_display_bridge = lcd_display_pkg.lcd_display_bridge:main',
            'gameplay_command_server = lcd_display_pkg.gameplay_command_server:main',
        ],
    },
)
