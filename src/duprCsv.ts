import { DuprCsvRow, Game, GameFormat } from "./types.js";

interface ExportUser {
  id: string;
  name: string;
  duprId?: string;
  externalId?: string;
}

const CSV_HEADERS = [
  "<leave empty>",
  "<leave empty>",
  "<leave empty>",
  "matchType",
  "event",
  "date",
  "playerA1",
  "playerA1DuprId",
  "playerA1ExternalId",
  "playerA2",
  "playerA2DuprId",
  "playerA2ExternalId",
  "playerB1",
  "playerB1DuprId",
  "playerB1ExternalId",
  "playerB2",
  "playerB2DuprId",
  "playerB2ExternalId",
  "<leave empty>",
  "teamAGame1",
  "teamBGame1",
  "teamAGame2",
  "teamBGame2",
  "teamAGame3",
  "teamBGame3",
  "teamAGame4",
  "teamBGame4",
  "teamAGame5",
  "teamBGame5"
] as const;

function csvEscape(value: string | number): string {
  const text = String(value ?? "");
  if (text.includes(",") || text.includes("\"") || text.includes("\n")) {
    return `"${text.replace(/\"/g, '""')}"`;
  }
  return text;
}

function parseScoreSets(score: string): Array<[number, number]> {
  const setMatches = [...score.matchAll(/(\d+)\s*-\s*(\d+)/g)];
  return setMatches.slice(0, 5).map((match) => [Number(match[1]), Number(match[2])]);
}

function padSets(sets: Array<[number, number]>): Array<[number | "", number | ""]> {
  const padded: Array<[number | "", number | ""]> = [...sets];
  while (padded.length < 5) {
    padded.push(["", ""]);
  }
  return padded;
}

function formatDate(value: string): string {
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return value;
  const month = dt.getUTCMonth() + 1;
  const day = dt.getUTCDate();
  const year = dt.getUTCFullYear() % 100;
  return `${month}/${day}/${String(year).padStart(2, "0")}`;
}

function getUser(usersById: Record<string, ExportUser>, id: string): ExportUser {
  return usersById[id] ?? { id, name: id };
}

function mapTeams(format: GameFormat, participantIds: string[], usersById: Record<string, ExportUser>) {
  const [p1, p2, p3, p4] = participantIds;
  if (format === "SINGLES") {
    return {
      team1p1: getUser(usersById, p1),
      team1p2: { id: "", name: "" },
      team2p1: getUser(usersById, p2),
      team2p2: { id: "", name: "" }
    };
  }

  return {
    team1p1: getUser(usersById, p1),
    team1p2: getUser(usersById, p2),
    team2p1: getUser(usersById, p3),
    team2p2: getUser(usersById, p4)
  };
}

export function buildDuprCsvRows(input: {
  tournamentName: string;
  games: Game[];
  usersById: Record<string, ExportUser>;
}): DuprCsvRow[] {
  return input.games.map((game) => {
    const sets = padSets(parseScoreSets(game.score));
    const teams = mapTeams(game.format, game.participantIds, input.usersById);
    const matchType = game.format === "SINGLES" ? "S" : "D";

    return {
      emptyA: "",
      emptyB: "",
      emptyC: "",
      matchType,
      event: input.tournamentName,
      date: formatDate(game.createdAt),
      playerA1: teams.team1p1.name,
      playerA1DuprId: teams.team1p1.duprId ?? "",
      playerA1ExternalId: teams.team1p1.externalId ?? "",
      playerA2: teams.team1p2.name,
      playerA2DuprId: teams.team1p2.duprId ?? "",
      playerA2ExternalId: teams.team1p2.externalId ?? "",
      playerB1: teams.team2p1.name,
      playerB1DuprId: teams.team2p1.duprId ?? "",
      playerB1ExternalId: teams.team2p1.externalId ?? "",
      playerB2: teams.team2p2.name,
      playerB2DuprId: teams.team2p2.duprId ?? "",
      playerB2ExternalId: teams.team2p2.externalId ?? "",
      emptyS: "",
      game1Team1: sets[0][0],
      game1Team2: sets[0][1],
      game2Team1: sets[1][0],
      game2Team2: sets[1][1],
      game3Team1: sets[2][0],
      game3Team2: sets[2][1],
      game4Team1: sets[3][0],
      game4Team2: sets[3][1],
      game5Team1: sets[4][0],
      game5Team2: sets[4][1]
    };
  });
}

export function toDuprCsv(rows: DuprCsvRow[]): string {
  const lines = [CSV_HEADERS.join(",")];

  for (const row of rows) {
    const values = [
      row.emptyA,
      row.emptyB,
      row.emptyC,
      row.matchType,
      row.event,
      row.date,
      row.playerA1,
      row.playerA1DuprId,
      row.playerA1ExternalId,
      row.playerA2,
      row.playerA2DuprId,
      row.playerA2ExternalId,
      row.playerB1,
      row.playerB1DuprId,
      row.playerB1ExternalId,
      row.playerB2,
      row.playerB2DuprId,
      row.playerB2ExternalId,
      row.emptyS,
      row.game1Team1,
      row.game1Team2,
      row.game2Team1,
      row.game2Team2,
      row.game3Team1,
      row.game3Team2,
      row.game4Team1,
      row.game4Team2,
      row.game5Team1,
      row.game5Team2
    ];
    lines.push(values.map(csvEscape).join(","));
  }

  return `${lines.join("\n")}\n`;
}
