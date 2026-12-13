# PartyBox

Jackbox-style party games: Quip Clash, Shirt Showdown, Job Jam, Fake Out,
Wits & Wagers, Telestrations, and Mafia.
One server hosts both the big-screen host page and the phone player page.

## Run locally
    npm install
    npm start
Open http://localhost:3000 on a big screen and click "Host a game".
Players open the same address (use your computer's local IP on the same Wi-Fi) and enter the room code.

## Deploy on Render
1. Push this folder to a GitHub repo (node_modules is git-ignored).
2. Render -> New -> Web Service (or Blueprint, it reads render.yaml) -> connect the repo.
3. Build command: npm install   Start command: npm start
4. Open your onrender.com URL. Host and players use the same link.

Note: the free plan sleeps after ~15 min idle, so open it a minute before game night.
