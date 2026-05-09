import { describe, expect, it } from "vitest";
import { buildDuprCsvRows, toDuprCsv } from "../src/duprCsv.js";

describe("DUPR tournament CSV export", () => {
  it("builds a CSV row for doubles matches", () => {
    const rows = buildDuprCsvRows({
      tournamentName: "City Open",
      games: [
        {
          id: "g_1",
          type: "DUPR",
          format: "DOUBLES",
          tournamentId: "t_123",
          createdBy: "u_1",
          participantIds: ["u_1", "u_2", "u_3", "u_4"],
          score: "11-7, 6-11, 11-9",
          createdAt: "2026-05-03T08:15:00.000Z"
        }
      ],
      usersById: {
        u_1: { id: "u_1", name: "Alex", duprId: "BK5V6D" },
        u_2: { id: "u_2", name: "Jordan", duprId: "X1Y2Z3" },
        u_3: { id: "u_3", name: "Riley", duprId: "Q2W3E4" },
        u_4: { id: "u_4", name: "Taylor", duprId: "M7N8P9" }
      }
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].matchType).toBe("D");
    expect(rows[0].playerA1DuprId).toBe("BK5V6D");

    const csv = toDuprCsv(rows);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toContain("<leave empty>,<leave empty>,<leave empty>,matchType,event,date");
    expect(lines[1]).toContain(",,,D,City Open,5/3/26,Alex,BK5V6D,");
    expect(lines[1]).toContain(",11,7,6,11,11,9,,,,");
  });

  it("fills missing sets with zeros and handles singles", () => {
    const rows = buildDuprCsvRows({
      tournamentName: "Singles Ladder",
      games: [
        {
          id: "g_2",
          type: "DUPR",
          format: "SINGLES",
          tournamentId: "t_55",
          createdBy: "u_10",
          participantIds: ["u_10", "u_11"],
          score: "11-4, 11-3",
          createdAt: "2026-05-03T08:15:00.000Z"
        }
      ],
      usersById: {
        u_10: { id: "u_10", name: "Pat" },
        u_11: { id: "u_11", name: "Sam" }
      }
    });

    expect(rows[0].matchType).toBe("S");
    expect(rows[0].playerA2).toBe("");
    expect(rows[0].game3Team1).toBe("");
    expect(rows[0].game3Team2).toBe("");
  });
});

