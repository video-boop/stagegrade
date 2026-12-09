# Security

## What to know before you deploy

- The OSC control port has no authentication. Anyone who can reach UDP port 9000 on
  the stagegrade computer can change looks on air. Run it on a private control
  network or VLAN, not on guest or public Wi-Fi, and do not expose it to the internet.
- By default the OSC server listens on all network interfaces. Use `--host` to bind
  it to the control network address only.
- stagegrade never touches the video signal. The worst a control-side problem can do
  is change or freeze a look. It cannot take a camera off air.
- Show files are plain YAML and can reference LUT files by path. Only load show files
  you trust.

## Reporting a problem

If you find a security problem, please do not post the details in a public issue.
Use "Report a vulnerability" under the Security tab of this repository. If that
option is not available, open an issue that says you have a security report, with no
details, and a maintainer will arrange a private channel.

This is a volunteer project. Reports are read as soon as someone is available, and
fixes are released as soon as they are tested.
