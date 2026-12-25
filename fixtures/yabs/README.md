# YABS

[YABS](https://github.com/masonr/yet-another-bench-script) is not vendored yet. The build session could not download files from other GitHub repos.

To add it, review the script at the commit you want, then run:

```bash
bash scripts/vendor-yabs.sh <full commit SHA>
```

That stores `yabs.sh`, its license and `LOCK.json` with the commit and checksum. Commit all three. Until then the `yabs` suite records `skipped`, with the reason.

Things to know:

- YABS downloads `fio` and `iperf3` binaries, and optionally Geekbench, while it runs. Pinning the script does not pin those.
- **Geekbench uploads its result to a public page.** It is off by default here. Set `geekbench: true` in the case options to turn it on.
- YABS is WTFPL v2, according to its repo page on 2026-10-27.
- YABS is a hardware baseline. It never feeds the headline metric.
