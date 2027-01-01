# Two tests that need your home

Two things can't be tried in a data center: a real home router, and an iPhone. The router hasn't been tried yet. On an iPhone calls have passed
between Wi-Fi and another phone's hotspot ([results](STATUS.md#on-real-devices)), but not yet on its own mobile data. Each is a test of its own, so do either or both.

| Test | You need | Time |
|---|---|---|
| [1. Router](#1-router) | A Mac (Apple silicon, macOS 15 or later) or Ubuntu 24.04 (x86-64), your own router, and somebody outside your network | half an hour, most of it installing |
| [2. iPhone](#2-iphone) | An iPhone with mobile data, and a link from us | ten minutes |

Your public IP address appears in the router test. Send it only in private, and take it out of anything you post.

## 1. Router

**The question:** can Blood ask a real router to open a port (by UPnP, NAT-PMP or PCP), and does it close it again?

**What it does to your router:** it opens one port to your computer, for ten minutes at a time, and closes it when you stop the program. While it's open, anybody on
the internet can reach the test program, which only answers small libp2p requests. Do this only on a router that is yours, or whose owner agrees.

### Prepare

1. In the router's settings, switch on **UPnP** (also called UPnP IGD), NAT-PMP or PCP. Remember whether it was off, to switch it off again afterwards.
2. Find the router's list of open ports ("port mappings", "UPnP clients" or the like), and note what is in it.
3. If you have two routers in a row, connect the computer to the one that has the internet connection.
4. Install Blood and the libraries as in [Getting started](GETTING-STARTED.md#installing). Then, unless you have the clone from there already, in which case start at its folder with the second line:

```sh
git clone https://github.com/Faolain/blood-libp2p.git && cd blood-libp2p
export PATH="$HOME/.blood/bin:$PATH"
blood pkg lock
blood build p2p.peerd.main --release -o peerd
```

### Open a port

```sh
./peerd --mode listen --listen /ip4/0.0.0.0/tcp/4001 --portmap 600 --timeout 1800
```

It runs for half an hour, or until Ctrl-C. If the computer asks whether `peerd` may take incoming connections, allow it. Within about ten seconds one of these lines comes:

| Line | Meaning |
|---|---|
| `"event":"mapped"` … `"external":"IP:PORT"` | The router says that the port is open. Go on. |
| `"why":"Fault.NoAnswer"` | The router speaks none of the three, or they are off. Check the setting. If it is on, that is a result too. |
| `"why":"Fault.NotPublic …"` | There is a second router, or your provider shares one address among customers. The test ends here, as it should. |
| `"why":"Fault.OnlyPermanent"` | The router knows only ports that stay open for good. Stop here and tell us. |
| any other `no_port_mapping` | Tell us the whole line. |

Look at the router's list: there should be a new entry named `libp2p`.

### Get in from outside

The address is made of the `external` line and the long ID after `"peer"` in the first line:

```
/ip4/IP/tcp/PORT/p2p/ID
```

Leave the program running, and do one of these:

- **Send us the address in private,** and we dial it.
- **Do it yourself** from a second computer that isn't on your network, for example on a phone's hotspot. Build `peerd` there as well, and:

```sh
./peerd --mode dial --do ping --peer ADDRESS --seed "$(printf 'b%.0s' $(seq 64))"
```

`"event":"done"` means that it got in. The `--seed` gives the second one an identity of its own; without it both have the same, and the dial fails with `BadAddress`.

### Close it

1. Press **Ctrl-C**. A line with `"event":"unmapped"` comes, and the entry is gone from the router's list. Everything else in the list is as before.
2. **The same over QUIC:** repeat all of it with `--listen /ip4/0.0.0.0/udp/4001/quic-v1`. The address is then `/ip4/IP/udp/PORT/quic-v1/p2p/ID`.
3. **Optional, after a crash:** start it again, and in a second terminal run `pkill -9 peerd`. The entry should go by itself within ten minutes. Some routers need a little longer.
4. Put the UPnP setting back to what it was.

### Send us

- Model and firmware of the router, and which of UPnP, NAT-PMP and PCP was on
- What the program printed, for TCP and for QUIC, with the IP address taken out
- Whether somebody outside got in, over each
- Whether the entry went away after Ctrl-C, and after the crash if you tried it
- Anything odd in the router's list

## 2. iPhone

**The question:** does a call between two web pages work on an iPhone, and does it go on when the phone switches between Wi-Fi and mobile data?

**What it does:** the page makes WebRTC calls to two test pages of ours and sends about 20 MB of made-up data. It uses neither camera nor microphone. It records times, the kind of
connection and the browser's version, never IP addresses. Our server sees your address as any website does.

**You need a link from us.** The test page runs on a server that we start for you, for one phone at a time. Tell us when you have ten minutes.

1. Connect the iPhone to **Wi-Fi**, and see that mobile data is on. Switch off any VPN and iCloud Private Relay, or tell us that they were on.
2. Open the link in **Safari**. Keep the phone unlocked and stay on the page. After a minute or two it says **Ready**.
3. Open **Control Center** (swipe down from the top right corner) and tap the **Wi-Fi** symbol to leave the Wi-Fi. Close Control Center and **wait 30 seconds**. Don't use the
   Settings app: that puts the page in the background.
4. Do the same to join the Wi-Fi again, and **wait 30 seconds**.
5. Repeat steps 3 and 4 **twice more**.
6. **In the background:** go to the home screen for 30 seconds, come back to Safari, and wait 30 seconds.
7. Press **Finish**. When it says **Done**, press **Copy the results** and send them to us.

If it says that something went wrong, or never gets to Ready, copy the results all the same. That is what we want to know.

### Send us

- The copied results
- Model of the iPhone and version of iOS (Settings, General, About)
- Whether it was on Wi-Fi with a VPN or Private Relay
- Anything you noticed, such as a page that reloaded itself
