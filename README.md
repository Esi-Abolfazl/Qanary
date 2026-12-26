<img src="docs/images/qanary-wordmark.svg" height="80" alt="Qanary">

Something won't load. Is it your Wi-Fi, the VPN, the site itself, or a filter somewhere in between?

Miners used to [carry a canary](https://en.wikipedia.org/wiki/Sentinel_species) down the shaft, because the bird noticed bad air before they did. Qanary does that job for your network. It keeps checking the sites and servers you rely on, shows the result as one color in your menu bar, and tells you when something important stops answering. It's most useful on filtered networks, where some things work and others don't.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/qanary-screenshot-dark.jpg">
  <img src="docs/images/qanary-screenshot-light.jpg" alt="The Qanary window in its red state. It says that Work is unreachable, and that Everyday and Home still work.">
</picture>

The services and the IP address in this picture are made up.

## Install

Get the latest version from the [Releases page](https://github.com/Esi-Abolfazl/Qanary/releases). The app isn't code-signed, so your system may complain the first time you open it.

On a Mac, drag Qanary to Applications and run this once:

```bash
xattr -cr /Applications/Qanary.app
```

If you'd rather not use the terminal, try to open the app once. Then go to **System Settings → Privacy & Security** and click **Open Anyway**.

Qanary is made for macOS 12 or later. On macOS 12 and 13, install the latest Safari update too, or some colors will be wrong.

On Windows, click "More info" and then "Run anyway".

On Linux, install the `.deb` you downloaded:

```bash
sudo apt install ./Qanary_*_Linux_x64.deb
```

The Mac version comes first. Windows and Linux get much less testing.

## Choose what to watch

Qanary starts with two lists, Global and Iran. Change them, delete them or add your own.

To add services, click **+** on a list and type one per line:

```text
Search: google.com
Mail: imap.example.com:993, smtp.example.com:465
NAS: 192.168.1.20:22
```

The name is optional, and the port is 443 unless you give another one. IPv6 addresses don't work yet.

For something at home, like a NAS or a router, use its IP address and a port that's open on it. In version 1.2.0 it can show as "TCP only"; after that, an open port simply counts as up.

## What the colors mean

- 🟢 Green: every list has something that works.
- 🟠 Orange: a whole list is unreachable.
- 🔴 Red: a whole critical list is unreachable.

Gray means you're offline, and yellow means a check is running.

One dead service doesn't change the color, but the window tells you which one it is. To make a list critical, open its **⋯** menu, choose **Edit list** and turn on **Critical**.

A service can also be **Blocked**. That means the server accepted the connection but HTTPS failed, which is often what filtering looks like.

## Get told when something breaks

You get an alert when:

- a critical list goes down or gets blocked, and when it's back
- you lose the internet completely
- your IP address moves to another country, for example because your VPN dropped (this one can be up to 5 minutes late)

Other lists stay quiet. If you're waiting for one service, open its **⋮** menu and choose **Tell me when it's back**.

On a Mac, say yes when Qanary asks to send notifications. If you said no, turn them on in **System Settings → Notifications → Qanary**. You can choose which alerts get a banner or a sound in Qanary's own Settings.

Closing the window doesn't stop the checks. To quit, right-click the menu bar icon.

## What goes over the network

Qanary has no account and no analytics. Your lists stay on your computer. But checking things means connecting to them, and each of these sees your IP address:

- The services you watch get a small request, by default every 30 seconds for critical lists and every 60 for the rest. It doesn't mention Qanary.
- An IP lookup service tells Qanary your public address, and [ipwho.is](https://ipwho.is) tells it the country. You can change the lookup services in Settings.
- Google gets the host names you watch, to send back their icons. To stop that, turn off **Load site icons from Google** in Settings.
- GitHub is asked for updates, which install on their own. You can turn off the installing in Settings.

If your system uses a proxy, the HTTPS checks go through it. SOCKS proxies and automatic proxy setup (PAC files) aren't supported, so with those the results can differ from what your browser sees.

## Work on Qanary

It's a [Tauri](https://tauri.app) app: Rust for the checks, React for the window. You need Rust, Node and pnpm, and the Xcode command line tools on a Mac.

```bash
pnpm install
pnpm tauri dev
pnpm test
```

To see the interface without the Rust part, run `pnpm dev` and open `http://localhost:1420/?mock`. `pnpm test:e2e` runs the browser tests and needs Chrome.

On a Mac, your lists and settings are in `~/Library/Application Support/com.qanary.app/config.json`. On Linux it's `~/.config/com.qanary.app/`, and on Windows `%APPDATA%\com.qanary.app\`.

The [changelog](CHANGELOG.md) has what's new, and the reasons behind the bigger decisions are in [docs/adr](docs/adr).

MIT licensed. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
