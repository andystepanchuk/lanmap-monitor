Sounds for status changes
=========================

The web page plays one sound when a device changes to a state. Put one file per state in this
folder (or in the folder named by the LANMAP_SOUNDS setting). The file name is the state:

  down        a device does not answer
  degraded3   packet loss above the level 3 limit
  degraded2   packet loss above the level 2 limit
  degraded1   packet loss above the level 1 limit
  up          a device is back to normal

Allowed extensions: .mp3  .ogg  .m4a  .aac  .wav   (if there are several, the first in this list is used)

Missing states get a simple default sound (.wav) the next time LAN Map Monitor starts. Your own
files are never replaced. Changes are picked up by the page within about 30 seconds.
