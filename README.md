# WhatsApp Link Share Bot

Share a link with the bot and it forwards it to the groups and users that opted in.

> This uses **Baileys**, an unofficial WhatsApp library. WhatsApp can ban the number.
> Use a separate SIM. The limits lower the risk but do not remove it.

## 1. Setup (Ubuntu VPS, Node.js 20 or newer)

```bash
node -v
git clone https://github.com/YOUR_NAME/YOUR_REPO.git whatsapp-share-bot
cd whatsapp-share-bot
nano index.js      # edit CONFIG at the top
npm install
npm start
```

Edit in `CONFIG`:

- `MONGO_URI` - MongoDB Atlas connection string (allow your VPS IP in Atlas)
- `OWNER_NUMBERS` - your own number, not the bot number, e.g. `['94771234567']`
- `PAIRING_NUMBER` - bot number for a pairing code, or `''` for a QR code

Because the password is inside `index.js`, keep the GitHub repo **private**,
or add the password only on the VPS.

**Never upload the `auth_session` folder.** Anyone who has it can use the bot's WhatsApp.

## 2. Run in the background

Log in once with `npm start`, wait for `WhatsApp connected`, press Ctrl+C, then:

```bash
cp whatsapp-bot.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now whatsapp-bot
journalctl -u whatsapp-bot -f
```

If your folder is not `/root/whatsapp-share-bot`, edit `WorkingDirectory` first.
Check the Node path with `which node` and edit `ExecStart` if it differs.

## 3. Use

1. Add the bot number to a group. A group admin sends `/on`.
2. Private users message the bot `/join`.
3. You send the bot a message containing a link, then reply `/send`.
4. The bot sends it slowly and reports the result.

| Who | Command | Action |
|---|---|---|
| Anyone | `/help` `/ping` `/myid` | Help, test, show your ID |
| User | `/join` `/stop` | Start or stop receiving |
| Group admin | `/on` `/off` | Enable or disable the group |
| Owner / sender | link, `/send`, `/cancel`, `/status` | Share a link |
| Owner | `/list` `/senders` `/addsender` `/delsender` | Manage |
| Owner | `/pause` `/resume` `/clearqueue` | Control the queue |

## Default limits

20-60 seconds between sends, 3 links per day, 50 chats, no repeated links,
auto pause after 3 failures in a row.

## Problems

- Owner commands do nothing: send `/myid` and add the full ID shown to `OWNER_NUMBERS`.
- Stopped with code 401: delete `auth_session` and log in again.
- Cannot connect at all: check for a newer `baileys` release.
