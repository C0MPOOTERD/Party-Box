# PartyBox

Jackbox-style party games: Quip Clash, Shirt Showdown, Job Jam, Fake Out,
Wits & Wagers, Joke-tastic, and Mafia.
One server hosts both the big-screen host page and the phone player page.

Joke-tastic has players write at least four unique questions and four
punchlines, then build five jokes from other players' banks. Jokes compete
head-to-head for votes and points.

## Run locally
    npm install
    npm start
Open http://localhost:3000 on a big screen and click "Host a game".
Players open the same address (use your computer's local IP on the same Wi-Fi) and enter the room code.

## Deploy on Render
1. Push this folder to a GitHub repo (node_modules is git-ignored).
2. In Render, create a Web Service or Blueprint and connect the repo. The Blueprint uses `npm ci`, starts with `npm start`, and checks `/health`.
3. Pushes to the connected branch automatically trigger a deploy.
4. Open your onrender.com URL. Host and players use the same link.

Note: the free plan sleeps after ~15 min idle, so open it a minute before game night.
