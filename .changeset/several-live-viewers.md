---
"@delacour/warden": minor
---

- Up to 5 viewers can watch and drive one device live at the same time. Opening a host's device from the Warden dashboard on the Mac no longer ends the laptop's `warden view`, and neither side drops to the screenshot page. The Mac that runs the device needs this version.
- When a viewer releases the device, the other views end (exit 11) instead of opening the screenshot page of a device that is shutting down.
- A 6th viewer waits 5 seconds for a place, then is refused with a clear message (exit 1, the lease is kept) instead of opening the screenshot page.
- A touch refused because another viewer holds a finger down no longer moves or lifts that viewer's finger.
