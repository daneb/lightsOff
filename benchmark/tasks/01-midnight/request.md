`2026-03-02 22:00-01:00 Acme: Deploy` comes out with `minutes: -1260`. It should be 180: three hours.

## Acceptance criteria

- Given `2026-03-02 22:00-01:00 Acme: Deploy`, when it is read, then `minutes` is 180.
- An entry whose end is earlier than its start ends on the next day, and its minutes are counted that way.
- It belongs to the day it started: `date`, `start` and `end` stay as they were written.
- An entry whose start and end are the same still has 0 minutes.

Out of scope: entries longer than 24 hours.
