# GoPickleAPI Project

Standalone backend API for GoPickle.

## Features

- Login by phone/email
- Buddy add/list by phone/email
- Clubs create/join/list
- Recreational and DUPR game logging (Singles/Doubles/Mixed)
- Tournament create/register/list
- Tournament DUPR CSV export for direct club upload

## DUPR CSV Export (Tournament)

1. Create/register your tournament.
2. Log tournament matches via `POST /games` with `type: "DUPR"` and `tournamentId` set.
3. Ensure each player has `duprId` set (via login/buddy payloads or `PATCH /users/:id/dupr-profile`).
4. Download upload-ready rows from `GET /tournaments/:id/dupr-export.csv`.

`GET /tournaments/:id/dupr-export.csv` returns headerless rows by default (ready for DUPR import). Add `?includeHeader=1` if you need the template header row.

Example game payload:

```json
{
  "createdBy": "u_abc123",
  "type": "DUPR",
  "format": "DOUBLES",
  "tournamentId": "t_abc123",
  "participantIds": ["u_1", "u_2", "u_3", "u_4"],
  "score": "11-8, 9-11, 11-6"
}
```

Set DUPR profile for a player:

```json
{
  "duprId": "BK5V6D",
  "externalId": ""
}
```

## Run

```bash
cd /Users/tadar01/Documents/GitHub/GoPickleAPI
npm install
npm run dev
```

## Test

```bash
cd /Users/tadar01/Documents/GitHub/GoPickleAPI
npm test
```

# GoPickleAPI

## Deploy

Hosted on Koyeb (free instance, Washington D.C.) via the `Dockerfile`.
See [DEPLOY.md](DEPLOY.md).
