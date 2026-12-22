# Run your own Shackle server

You do not need this to use Shackle: the app works with the public server right away. Run your own if you want your own accounts and no dependence on anyone else's server.

There are two ways to do it:

- [**Do it yourself**](#do-it-yourself): about 15 minutes, with one command to run.
- [**Let an AI assistant do it**](#let-an-ai-assistant-do-it): paste a ready-made text and follow along.

## What you need

- **A server** with Ubuntu or Debian and a public IPv4 address (a "VPS"). 1 GB of memory should be enough. Shackle needs ports 80 and 443 for itself, so use a server without another website on it.
- **A web address** you control, for example `remote.example.com`. Browsers only allow remote control over a secure connection, and that needs a name, not just a number.
- **A way to log in** to the server (SSH). Your hosting company shows you how.

Pick a server near you. When two computers cannot reach each other directly, the picture travels through it.

## Do it yourself

**1. Point the web address to the server.** At your domain provider, add an **A record** from your address to the server's IP. On Cloudflare, choose **DNS only** (grey cloud).

**2. Open the ports** in your hosting company's control panel, if it has a firewall:

| Port | Type | For |
| --- | --- | --- |
| 80, 443 | TCP | Web page and certificate |
| 3478 | TCP and UDP | Relay |
| 49160 to 49200 | UDP | Relay |

**3. Log in to the server and download Shackle.** If `git` is missing, run `sudo apt-get install -y git` first.

```sh
git clone https://github.com/silicodey/shackle.git && cd shackle
```

**4. Run the installer.** It checks everything first, installs Docker if needed, sets up HTTPS and the relay, and shows a one-time setup code.

```sh
sudo ./install.sh
```

To see whether everything is ready without changing anything, run `./install.sh --check --domain remote.example.com`.

**5. Create your account.** Open your address in a browser and enter the setup code. Then turn on two-step verification under your email address.

**6. Connect your computers.** [Download the app](https://github.com/silicodey/shackle/releases/latest) on each one, then:

1. In **Settings > Connection server**, enter `https://` and your address, and save. Two computers can only find each other on the same server.
2. To reach a computer when nobody is there: under **Unattended access**, sign in and set an access password.
3. On the computer you connect from, open **My computers**, or your address in a browser.

Others can use your server with an ID and one-time password, without an account. To give someone an account, open **Users** on the web page and send an invite link.

## Let an AI assistant do it

This works best with an assistant that can run commands on your server or in your terminal. One that can only chat will tell you what to type instead.

Copy this text, fill in the two lines, and paste it:

```text
Help me set up my own Shackle server (free, open-source remote desktop).

My web address: remote.example.com
How I log in to my server: ssh root@203.0.113.10

Read this guide first and follow its section "Instructions for the assistant":
https://raw.githubusercontent.com/silicodey/shackle/main/SELF-HOSTING.md

I may not be technical. Go one step at a time, say what each command does before
you run it, and ask me before you change anything outside the Shackle folder.
```

Never paste a password or private key into a chat. Log in yourself, or use an SSH key that is already on your computer.

### Instructions for the assistant

Goal: a working server at `https://DOMAIN`, an owner account created by the user, and the user's computers connected to it. Work in this order. Do not skip a check.

**Rules**

- Never ask for, print or store passwords, private keys, the contents of `.env`, or `TURN_SECRET`. The user types their account password and access passwords themselves, in the browser and the app.
- If you have no access to the server, give the user one command at a time and ask for its output.
- Ask before installing Docker, changing a firewall, or stopping a program that is already running. Never stop or reconfigure an existing web server just to free a port: explain the conflict and let the user decide.
- Do not run `docker compose down -v` or delete volumes. That erases accounts and linked computers.
- Do not edit Shackle's code or `docker-compose.yml` to get past an error.
- Report what you verified. Do not say it works because a command finished.

**Steps**

1. Ask for the web address and how the user logs in, if they are not given. Confirm the system: `cat /etc/os-release` (Ubuntu or Debian).
2. Install git if missing, then: `git clone https://github.com/silicodey/shackle.git && cd shackle`. If the folder exists, use it.
3. Run `./install.sh --check --domain DOMAIN`. It changes nothing. Solve what it reports:
   - *does not point to this server yet*: tell the user which A record to add. It can take minutes to hours to become visible.
   - *port is already used*: see the rules above.
4. Tell the user which ports to open in the hosting company's control panel: 80 and 443 TCP, 3478 TCP and UDP, 49160 to 49200 UDP. You usually cannot see that firewall from the server.
5. Explain that the next command installs Docker if missing and opens ports in `ufw` if it is active. After a yes, run `sudo ./install.sh --domain DOMAIN --yes`.
   - Exit code 0: running and reachable over HTTPS.
   - Exit code 3: running, but not reachable over HTTPS. Check the ports from step 4, then `sudo docker compose logs caddy`.
   - Exit code 1: stopped, with the reason. It is safe to run again.
6. Have the user open `https://DOMAIN` at once and create the account with the setup code. Then check that `curl -s https://DOMAIN/api/state` contains `"needsSetup":false`.
7. Recommend two-step verification, under the email address at the top of the page.
8. Guide the user through "Connect your computers" above, one computer at a time. On a Mac, Shackle also needs **Screen Recording** and **Accessibility** in System Settings, and a restart of the app.
9. Finish with a real connection between two of the user's devices, best with one on mobile data. Then show the user how to update and back up.

## Look after it

Run these in the `shackle` folder.

**Update:**

```sh
git pull && sudo docker compose up -d --build
```

**Back up.** This stops the server for a few seconds. Running sessions continue.

```sh
sudo docker compose stop shackle && sudo docker compose cp shackle:/data ./shackle-backup && sudo docker compose start shackle
```

Move the `shackle-backup` folder somewhere else and keep it private: it holds your accounts. Delete or rename an older one first. Keep a copy of `.env` too.

**Restore:**

```sh
sudo docker compose stop shackle
sudo docker compose run --rm --no-deps shackle sh -c 'rm -f /data/shackle.db*'
sudo docker compose cp ./shackle-backup/. shackle:/data
sudo docker compose start shackle
```

This replaces everything on the server with the backup.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| The address does not open | Open the ports in the hosting company's control panel. Check `sudo docker compose ps`: three services should be running |
| A certificate warning | Check that the address points to this server and is not behind a proxy. Then see `sudo docker compose logs caddy` |
| You lost the setup code | `sudo docker compose logs shackle` |
| Connections work at home but not on mobile data | The relay ports are closed: 3478 (TCP and UDP) and 49160 to 49200 (UDP) |
| A computer does not appear | Check that its app uses your address under **Settings > Connection server** |
| "The remote computer could not share its screen" on a Mac | Remove Shackle under **Screen Recording** and **Accessibility** in System Settings, allow it again, and restart the app |

All server settings, and other ways to host it, are in the [README](README.md#run-the-server).
