export type GameType = "REC" | "DUPR";
export type GameFormat = "SINGLES" | "DOUBLES" | "MIXED";

export interface User {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  duprId?: string;
  externalId?: string;
  buddyIds: string[];
}

export interface Club {
  id: string;
  name: string;
  description?: string;
  createdBy: string;
  memberIds: string[];
}

export interface Game {
  id: string;
  type: GameType;
  format: GameFormat;
  tournamentId?: string;
  clubId?: string;
  createdBy: string;
  participantIds: string[];
  score: string;
  createdAt: string;
}

export interface DuprCsvRow {
  emptyA: string;
  emptyB: string;
  emptyC: string;
  matchType: "S" | "D";
  event: string;
  date: string;
  playerA1: string;
  playerA1DuprId: string;
  playerA1ExternalId: string;
  playerA2: string;
  playerA2DuprId: string;
  playerA2ExternalId: string;
  playerB1: string;
  playerB1DuprId: string;
  playerB1ExternalId: string;
  playerB2: string;
  playerB2DuprId: string;
  playerB2ExternalId: string;
  emptyS: string;
  game1Team1: number | "";
  game1Team2: number | "";
  game2Team1: number | "";
  game2Team2: number | "";
  game3Team1: number | "";
  game3Team2: number | "";
  game4Team1: number | "";
  game4Team2: number | "";
  game5Team1: number | "";
  game5Team2: number | "";
}

export interface Tournament {
  id: string;
  name: string;
  eventType: GameFormat;
  clubId?: string;
  createdBy: string;
  participantIds: string[];
  status: "PLANNED" | "ACTIVE" | "DONE";
  createdAt: string;
}

export interface Store {
  users: User[];
  clubs: Club[];
  games: Game[];
  tournaments: Tournament[];
}

