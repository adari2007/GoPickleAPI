import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

const storePath = path.resolve(process.cwd(), "data", "store.json");
const runDbTests = process.env.RUN_DB_INTEGRATION_TESTS === "1";
const describeWithDb = runDbTests ? describe : describe.skip;

describeWithDb("GoPickle API", () => {
  beforeEach(() => {
    if (fs.existsSync(storePath)) {
      fs.unlinkSync(storePath);
    }
  });

  it("logs in with email and adds a buddy by phone", async () => {
    const app = createApp();

    const login = await request(app).post("/auth/login").send({
      email: "newplayer@gopickle.app",
      name: "New Player"
    });

    expect(login.status).toBe(200);
    expect(login.body.user.id).toBeTruthy();

    const addBuddy = await request(app).post("/buddies/add").send({
      userId: login.body.user.id,
      buddyPhone: "+15550101010",
      buddyName: "Buddy One"
    });

    expect(addBuddy.status).toBe(200);
    expect(addBuddy.body.buddy.phone).toBe("+15550101010");
  });

  it("creates a DUPR doubles game", async () => {
    const app = createApp();

    const login = await request(app).post("/auth/login").send({
      email: "captain@gopickle.app",
      name: "Captain"
    });

    const game = await request(app).post("/games").send({
      createdBy: login.body.user.id,
      type: "DUPR",
      format: "DOUBLES",
      participantIds: [login.body.user.id, "u_demo_1", "u_demo_2", "u_fake_4"],
      score: "11-8, 9-11, 11-6"
    });

    expect(game.status).toBe(201);
    expect(game.body.game.type).toBe("DUPR");
    expect(game.body.game.format).toBe("DOUBLES");
  });
});

