import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import { z } from "zod";
import { pool } from "./db.js";
import { buildDuprCsvRows, toDuprCsv } from "./duprCsv.js";
const schema = process.env.DB_SCHEMA || "GoPickle";
const s = `"${schema}"`;
export function createApp() {
    const app = express();
    app.use(cors());
    app.use(express.json());
    app.get("/health", (_req, res) => {
        res.json({ ok: true, service: "gopickle-api" });
    });
    // ── Auth ──────────────────────────────────────────────────────────────────
    app.post("/auth/register", async (req, res) => {
        const bodySchema = z.object({
            name: z.string().min(2),
            email: z.string().email().optional(),
            phone: z.string().min(7).optional(),
            password: z.string().min(6)
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success || (!parsed.data.email && !parsed.data.phone)) {
            return res.status(400).json({ message: "Provide name, password, and email or phone." });
        }
        const { name, email, phone, password } = parsed.data;
        const client = await pool.connect();
        try {
            const existing = await client.query(`SELECT id FROM ${s}.users WHERE ($1::text IS NOT NULL AND lower(email)=lower($1)) OR ($2::text IS NOT NULL AND phone=$2) LIMIT 1`, [email ?? null, phone ?? null]);
            if (existing.rows.length > 0) {
                return res.status(409).json({ message: "An account with this email or phone already exists. Please sign in." });
            }
            const passwordHash = await bcrypt.hash(password, 10);
            const id = `u_${nanoid(8)}`;
            const result = await client.query(`INSERT INTO ${s}.users (id, name, email, phone, buddy_ids, password_hash) VALUES ($1,$2,$3,$4,'{}', $5) RETURNING *`, [id, name, email ?? null, phone ?? null, passwordHash]);
            const user = rowToUser(result.rows[0]);
            return res.status(201).json({ token: `demo-token-${user.id}`, user });
        }
        finally {
            client.release();
        }
    });
    app.post("/auth/login", async (req, res) => {
        const bodySchema = z.object({
            email: z.string().email().optional(),
            phone: z.string().min(7).optional(),
            password: z.string().min(1),
            duprId: z.string().optional(),
            externalId: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success || (!parsed.data.email && !parsed.data.phone)) {
            return res.status(400).json({ message: "Provide email or phone and password." });
        }
        const { email, phone, password, duprId, externalId } = parsed.data;
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT * FROM ${s}.users WHERE ($1::text IS NOT NULL AND lower(email)=lower($1)) OR ($2::text IS NOT NULL AND phone=$2) LIMIT 1`, [email ?? null, phone ?? null]);
            if (result.rows.length === 0) {
                return res.status(404).json({ message: "No account found. Please create an account first." });
            }
            const row = result.rows[0];
            if (row.password_hash) {
                const valid = await bcrypt.compare(password, row.password_hash);
                if (!valid) {
                    return res.status(401).json({ message: "Incorrect password." });
                }
            }
            let user = rowToUser(row);
            if (duprId || externalId) {
                const updated = await client.query(`UPDATE ${s}.users SET dupr_id = COALESCE($1, dupr_id), external_id = COALESCE($2, external_id) WHERE id=$3 RETURNING *`, [duprId ?? null, externalId ?? null, user.id]);
                user = rowToUser(updated.rows[0]);
            }
            return res.json({ token: `demo-token-${user.id}`, user });
        }
        finally {
            client.release();
        }
    });
    // ── Users ─────────────────────────────────────────────────────────────────
    app.get("/users/search", async (req, res) => {
        const q = String(req.query.q ?? "").trim();
        const currentUserId = String(req.query.userId ?? "").trim();
        if (q.length < 2)
            return res.json({ users: [] });
        const pattern = `%${q}%`;
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT * FROM ${s}.users
         WHERE (lower(name) LIKE lower($1) OR lower(email) LIKE lower($1) OR phone LIKE $1)
           AND ($2 = '' OR id != $2)
         ORDER BY name ASC
         LIMIT 20`, [pattern, currentUserId]);
            return res.json({ users: result.rows.map(rowToUser) });
        }
        finally {
            client.release();
        }
    });
    // ── Buddies ───────────────────────────────────────────────────────────────
    app.post("/buddies/add", async (req, res) => {
        const bodySchema = z.object({
            userId: z.string(),
            buddyId: z.string().optional(),
            buddyEmail: z.string().email().optional(),
            buddyPhone: z.string().min(8).optional(),
            buddyName: z.string().min(2).optional(),
            buddyDuprId: z.string().optional(),
            buddyExternalId: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success || (!parsed.data.buddyId && !parsed.data.buddyEmail && !parsed.data.buddyPhone)) {
            return res.status(400).json({ message: "Provide buddy phone or email." });
        }
        const { userId, buddyId, buddyEmail, buddyPhone, buddyName, buddyDuprId, buddyExternalId } = parsed.data;
        const client = await pool.connect();
        try {
            const userRes = await client.query(`SELECT * FROM ${s}.users WHERE id=$1`, [userId]);
            if (userRes.rows.length === 0)
                return res.status(404).json({ message: "User not found." });
            const user = rowToUser(userRes.rows[0]);
            // If buddyId provided (e.g. from search results), look up directly
            let buddyRes = buddyId
                ? await client.query(`SELECT * FROM ${s}.users WHERE id=$1 LIMIT 1`, [buddyId])
                : await client.query(`SELECT * FROM ${s}.users WHERE ($1::text IS NOT NULL AND lower(email)=lower($1)) OR ($2::text IS NOT NULL AND phone=$2) LIMIT 1`, [buddyEmail ?? null, buddyPhone ?? null]);
            let buddy;
            if (buddyRes.rows.length > 0) {
                buddy = rowToUser(buddyRes.rows[0]);
                if (buddyDuprId || buddyExternalId) {
                    const updated = await client.query(`UPDATE ${s}.users SET dupr_id = COALESCE($1, dupr_id), external_id = COALESCE($2, external_id) WHERE id=$3 RETURNING *`, [buddyDuprId ?? null, buddyExternalId ?? null, buddy.id]);
                    buddy = rowToUser(updated.rows[0]);
                }
            }
            else {
                const id = `u_${nanoid(8)}`;
                const ins = await client.query(`INSERT INTO ${s}.users (id, name, email, phone, buddy_ids, dupr_id, external_id) VALUES ($1,$2,$3,$4,'{}',$5,$6) RETURNING *`, [id, buddyName || "GoPickle Player", buddyEmail ?? null, buddyPhone ?? null, buddyDuprId ?? null, buddyExternalId ?? null]);
                buddy = rowToUser(ins.rows[0]);
            }
            if (!user.buddyIds.includes(buddy.id)) {
                await client.query(`UPDATE ${s}.users SET buddy_ids = array_append(buddy_ids, $1) WHERE id=$2`, [buddy.id, user.id]);
            }
            if (!buddy.buddyIds.includes(user.id)) {
                await client.query(`UPDATE ${s}.users SET buddy_ids = array_append(buddy_ids, $1) WHERE id=$2`, [user.id, buddy.id]);
            }
            const updated = rowToUser((await client.query(`SELECT * FROM ${s}.users WHERE id=$1`, [buddy.id])).rows[0]);
            return res.json({ buddy: updated });
        }
        finally {
            client.release();
        }
    });
    app.get("/buddies/:userId", async (req, res) => {
        const client = await pool.connect();
        try {
            const userRes = await client.query(`SELECT * FROM ${s}.users WHERE id=$1`, [req.params.userId]);
            if (userRes.rows.length === 0)
                return res.status(404).json({ message: "User not found." });
            const user = rowToUser(userRes.rows[0]);
            const buddiesRes = await client.query(`SELECT * FROM ${s}.users WHERE id = ANY($1)`, [user.buddyIds]);
            return res.json({ buddies: buddiesRes.rows.map(rowToUser) });
        }
        finally {
            client.release();
        }
    });
    app.patch("/users/:id/profile", async (req, res) => {
        const bodySchema = z.object({
            duprId: z.string().optional(),
            duprRating: z.number().min(0).max(8).optional().nullable(),
            duprRatingSingles: z.number().min(0).max(8).optional().nullable(),
            duprRatingDoubles: z.number().min(0).max(8).optional().nullable(),
            duprRatingMixed: z.number().min(0).max(8).optional().nullable(),
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { duprId, duprRating, duprRatingSingles, duprRatingDoubles, duprRatingMixed } = parsed.data;
        const client = await pool.connect();
        try {
            const sets = [];
            const vals = [];
            if (duprId !== undefined) {
                sets.push(`dupr_id=$${vals.length + 1}`);
                vals.push(duprId || null);
            }
            if (duprRating !== undefined) {
                sets.push(`dupr_rating=$${vals.length + 1}`);
                vals.push(duprRating);
            }
            if (duprRatingSingles !== undefined) {
                sets.push(`dupr_rating_singles=$${vals.length + 1}`);
                vals.push(duprRatingSingles);
            }
            if (duprRatingDoubles !== undefined) {
                sets.push(`dupr_rating_doubles=$${vals.length + 1}`);
                vals.push(duprRatingDoubles);
            }
            if (duprRatingMixed !== undefined) {
                sets.push(`dupr_rating_mixed=$${vals.length + 1}`);
                vals.push(duprRatingMixed);
            }
            if (sets.length === 0)
                return res.status(400).json({ message: "Nothing to update." });
            vals.push(req.params.id);
            const result = await client.query(`UPDATE ${s}.users SET ${sets.join(", ")} WHERE id=$${vals.length} RETURNING *`, vals);
            if (result.rows.length === 0)
                return res.status(404).json({ message: "User not found." });
            return res.json({ user: rowToUser(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.patch("/users/:id/dupr-profile", async (req, res) => {
        const bodySchema = z.object({
            duprId: z.string().min(1),
            externalId: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid DUPR profile payload." });
        const client = await pool.connect();
        try {
            const updated = await client.query(`UPDATE ${s}.users SET dupr_id=$1, external_id=$2 WHERE id=$3 RETURNING *`, [parsed.data.duprId, parsed.data.externalId ?? null, req.params.id]);
            if (updated.rows.length === 0)
                return res.status(404).json({ message: "User not found." });
            return res.json({ user: rowToUser(updated.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    // ── Clubs ─────────────────────────────────────────────────────────────────
    app.post("/clubs", async (req, res) => {
        const bodySchema = z.object({
            createdBy: z.string(),
            name: z.string().min(2),
            description: z.string().optional(),
            privacy: z.enum(["PUBLIC", "PRIVATE"]).optional().default("PUBLIC"),
            allowDirectJoin: z.boolean().optional().default(true),
            location: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid club payload." });
        const { createdBy, name, description, privacy, allowDirectJoin, location } = parsed.data;
        const client = await pool.connect();
        try {
            const ownerRes = await client.query(`SELECT id FROM ${s}.users WHERE id=$1`, [createdBy]);
            if (ownerRes.rows.length === 0)
                return res.status(404).json({ message: "Owner user not found." });
            const id = `c_${nanoid(8)}`;
            const joinCode = generateJoinCode();
            const result = await client.query(`INSERT INTO ${s}.clubs (id, name, description, created_by, member_ids, privacy, allow_direct_join, location, join_code) VALUES ($1,$2,$3,$4,ARRAY[$4],$5,$6,$7,$8) RETURNING *`, [id, name, description ?? null, createdBy, privacy, allowDirectJoin, location ?? null, joinCode]);
            return res.status(201).json({ club: rowToClub(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.patch("/clubs/:clubId", async (req, res) => {
        const bodySchema = z.object({
            directorId: z.string(),
            privacy: z.enum(["PUBLIC", "PRIVATE"]).optional(),
            allowDirectJoin: z.boolean().optional(),
            location: z.string().optional(),
            description: z.string().optional(),
            regenerateCode: z.boolean().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const clubRes = await client.query(`SELECT * FROM ${s}.clubs WHERE id=$1`, [req.params.clubId]);
            if (clubRes.rows.length === 0)
                return res.status(404).json({ message: "Club not found." });
            if (clubRes.rows[0].created_by !== parsed.data.directorId) {
                return res.status(403).json({ message: "Only the director can update club settings." });
            }
            const { privacy, allowDirectJoin, location, description, regenerateCode } = parsed.data;
            const newCode = regenerateCode ? generateJoinCode() : undefined;
            const updated = await client.query(`UPDATE ${s}.clubs SET
           privacy = COALESCE($1, privacy),
           location = COALESCE($2, location),
           description = COALESCE($3, description),
           join_code = COALESCE($4, join_code),
           allow_direct_join = CASE WHEN $5::boolean IS NULL THEN allow_direct_join ELSE $5::boolean END
         WHERE id=$6 RETURNING *`, [privacy ?? null, location ?? null, description ?? null, newCode ?? null, allowDirectJoin ?? null, req.params.clubId]);
            return res.json({ club: rowToClub(updated.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.post("/clubs/:clubId/join", async (req, res) => {
        const bodySchema = z.object({ userId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid join payload." });
        const client = await pool.connect();
        try {
            const clubRes = await client.query(`SELECT * FROM ${s}.clubs WHERE id=$1`, [req.params.clubId]);
            if (clubRes.rows.length === 0)
                return res.status(404).json({ message: "Club not found." });
            const club = rowToClub(clubRes.rows[0]);
            if (club.memberIds.includes(parsed.data.userId)) {
                return res.json({ club, status: "member" });
            }
            if (club.privacy === "PRIVATE") {
                if (!club.allowDirectJoin) {
                    return res.status(403).json({ message: "This club is not accepting join requests. Use a join code or contact the director." });
                }
                const existing = await client.query(`SELECT id, status FROM ${s}.club_join_requests WHERE club_id=$1 AND user_id=$2 LIMIT 1`, [club.id, parsed.data.userId]);
                if (existing.rows.length > 0 && existing.rows[0].status === "PENDING") {
                    return res.status(409).json({ message: "Join request already pending.", requestStatus: "PENDING" });
                }
                const reqId = `jr_${nanoid(8)}`;
                await client.query(`INSERT INTO ${s}.club_join_requests (id, club_id, user_id) VALUES ($1,$2,$3) ON CONFLICT (club_id,user_id) DO UPDATE SET status='PENDING', created_at=now()`, [reqId, club.id, parsed.data.userId]);
                return res.status(202).json({ message: "Join request submitted. Awaiting director approval.", status: "requested" });
            }
            await client.query(`UPDATE ${s}.clubs SET member_ids = array_append(member_ids, $1) WHERE id=$2`, [parsed.data.userId, club.id]);
            const updated = rowToClub((await client.query(`SELECT * FROM ${s}.clubs WHERE id=$1`, [club.id])).rows[0]);
            return res.json({ club: updated, status: "member" });
        }
        finally {
            client.release();
        }
    });
    app.post("/clubs/join-by-code/:code", async (req, res) => {
        const bodySchema = z.object({ userId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const clubRes = await client.query(`SELECT * FROM ${s}.clubs WHERE join_code=$1`, [req.params.code.toUpperCase()]);
            if (clubRes.rows.length === 0)
                return res.status(404).json({ message: "Invalid join code." });
            const club = rowToClub(clubRes.rows[0]);
            if (!club.memberIds.includes(parsed.data.userId)) {
                await client.query(`UPDATE ${s}.clubs SET member_ids = array_append(member_ids, $1) WHERE id=$2`, [parsed.data.userId, club.id]);
            }
            const updated = rowToClub((await client.query(`SELECT * FROM ${s}.clubs WHERE id=$1`, [club.id])).rows[0]);
            return res.json({ club: updated, message: `Joined ${club.name}!` });
        }
        finally {
            client.release();
        }
    });
    app.get("/clubs", async (_req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT * FROM ${s}.clubs`);
            return res.json({ clubs: result.rows.map(rowToClub) });
        }
        finally {
            client.release();
        }
    });
    app.get("/clubs/:clubId", async (req, res) => {
        const client = await pool.connect();
        try {
            const clubRes = await client.query(`SELECT * FROM ${s}.clubs WHERE id=$1`, [req.params.clubId]);
            if (clubRes.rows.length === 0)
                return res.status(404).json({ message: "Club not found." });
            const club = rowToClub(clubRes.rows[0]);
            const [membersRes, pendingRes] = await Promise.all([
                client.query(`SELECT id, name, email, phone, dupr_rating FROM ${s}.users WHERE id = ANY($1::text[])`, [club.memberIds]),
                client.query(`SELECT user_id FROM ${s}.club_invites WHERE club_id=$1 AND status='PENDING'`, [req.params.clubId])
            ]);
            return res.json({
                club: {
                    ...club,
                    members: membersRes.rows.map(r => ({ ...rowToUser(r), duprRating: r.dupr_rating ?? undefined })),
                    pendingInviteUserIds: pendingRes.rows.map((r) => r.user_id)
                }
            });
        }
        finally {
            client.release();
        }
    });
    // ── Club join requests ─────────────────────────────────────────────────────
    app.get("/clubs/:clubId/join-requests", async (req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`
        SELECT jr.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone
        FROM ${s}.club_join_requests jr
        JOIN ${s}.users u ON u.id = jr.user_id
        WHERE jr.club_id=$1 AND jr.status='PENDING'
        ORDER BY jr.created_at ASC`, [req.params.clubId]);
            return res.json({
                requests: result.rows.map((r) => ({
                    id: r.id, clubId: r.club_id, userId: r.user_id,
                    userName: r.user_name, userEmail: r.user_email ?? undefined,
                    userPhone: r.user_phone ?? undefined, status: r.status, createdAt: r.created_at
                }))
            });
        }
        finally {
            client.release();
        }
    });
    app.post("/club-join-requests/:id/approve", async (req, res) => {
        const bodySchema = z.object({ directorId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const reqRes = await client.query(`SELECT * FROM ${s}.club_join_requests WHERE id=$1`, [req.params.id]);
            if (reqRes.rows.length === 0)
                return res.status(404).json({ message: "Request not found." });
            const jr = reqRes.rows[0];
            const clubRes = await client.query(`SELECT created_by FROM ${s}.clubs WHERE id=$1`, [jr.club_id]);
            if (clubRes.rows[0]?.created_by !== parsed.data.directorId) {
                return res.status(403).json({ message: "Only the director can approve join requests." });
            }
            await Promise.all([
                client.query(`UPDATE ${s}.club_join_requests SET status='APPROVED' WHERE id=$1`, [req.params.id]),
                client.query(`UPDATE ${s}.clubs SET member_ids = array_append(member_ids, $1) WHERE id=$2 AND NOT ($1 = ANY(member_ids))`, [jr.user_id, jr.club_id])
            ]);
            return res.json({ message: "Request approved." });
        }
        finally {
            client.release();
        }
    });
    app.post("/club-join-requests/:id/deny", async (req, res) => {
        const bodySchema = z.object({ directorId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const reqRes = await client.query(`SELECT club_id FROM ${s}.club_join_requests WHERE id=$1`, [req.params.id]);
            if (reqRes.rows.length === 0)
                return res.status(404).json({ message: "Request not found." });
            const clubRes = await client.query(`SELECT created_by FROM ${s}.clubs WHERE id=$1`, [reqRes.rows[0].club_id]);
            if (clubRes.rows[0]?.created_by !== parsed.data.directorId) {
                return res.status(403).json({ message: "Only the director can deny join requests." });
            }
            await client.query(`UPDATE ${s}.club_join_requests SET status='DENIED' WHERE id=$1`, [req.params.id]);
            return res.json({ message: "Request denied." });
        }
        finally {
            client.release();
        }
    });
    // ── Club sessions ─────────────────────────────────────────────────────────
    app.post("/clubs/:clubId/sessions", async (req, res) => {
        const bodySchema = z.object({
            createdBy: z.string(),
            name: z.string().min(2),
            sessionType: z.enum(["REC", "COMPETITIVE", "DUPR"]).optional().default("COMPETITIVE"),
            format: z.enum(["SINGLES", "DOUBLES", "MIXED"]).optional().default("DOUBLES"),
            skillMin: z.string().optional(),
            skillMax: z.string().optional(),
            scheduledAt: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid session payload." });
        const { createdBy, name, sessionType, format, skillMin, skillMax, scheduledAt } = parsed.data;
        const client = await pool.connect();
        try {
            const id = `cs_${nanoid(8)}`;
            const result = await client.query(`INSERT INTO ${s}.club_sessions (id, club_id, name, session_type, format, skill_min, skill_max, created_by, scheduled_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [id, req.params.clubId, name, sessionType, format, skillMin ?? null, skillMax ?? null, createdBy, scheduledAt ?? null]);
            return res.status(201).json({ session: rowToSession(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.get("/clubs/:clubId/sessions", async (req, res) => {
        const client = await pool.connect();
        try {
            const [sessionsRes] = await Promise.all([
                client.query(`SELECT cs.*, COUNT(g.id) AS games_count
          FROM ${s}.club_sessions cs
          LEFT JOIN ${s}.games g ON g.session_id = cs.id
          WHERE cs.club_id=$1
          GROUP BY cs.id
          ORDER BY cs.created_at DESC`, [req.params.clubId])
            ]);
            return res.json({ sessions: sessionsRes.rows.map(r => ({ ...rowToSession(r), gamesCount: parseInt(r.games_count) || 0 })) });
        }
        finally {
            client.release();
        }
    });
    app.post("/club-sessions/:sessionId/approve", async (req, res) => {
        const bodySchema = z.object({ directorId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const sesRes = await client.query(`SELECT * FROM ${s}.club_sessions WHERE id=$1`, [req.params.sessionId]);
            if (sesRes.rows.length === 0)
                return res.status(404).json({ message: "Session not found." });
            const clubRes = await client.query(`SELECT created_by FROM ${s}.clubs WHERE id=$1`, [sesRes.rows[0].club_id]);
            if (clubRes.rows[0]?.created_by !== parsed.data.directorId) {
                return res.status(403).json({ message: "Only the director can approve sessions." });
            }
            await client.query(`UPDATE ${s}.club_sessions SET status='APPROVED' WHERE id=$1`, [req.params.sessionId]);
            return res.json({ message: "Session approved." });
        }
        finally {
            client.release();
        }
    });
    // ── Club analytics ────────────────────────────────────────────────────────
    app.get("/clubs/:clubId/analytics", async (req, res) => {
        const client = await pool.connect();
        try {
            const clubRes = await client.query(`SELECT member_ids FROM ${s}.clubs WHERE id=$1`, [req.params.clubId]);
            if (clubRes.rows.length === 0)
                return res.status(404).json({ message: "Club not found." });
            const memberIds = clubRes.rows[0].member_ids ?? [];
            const [sessionsRes, gamesRes, ratingRes, topRes] = await Promise.all([
                client.query(`SELECT COUNT(*) FROM ${s}.club_sessions WHERE club_id=$1`, [req.params.clubId]),
                client.query(`SELECT COUNT(*) FROM ${s}.games WHERE club_id=$1`, [req.params.clubId]),
                client.query(`SELECT AVG(dupr_rating) FROM ${s}.users WHERE id = ANY($1::text[]) AND dupr_rating IS NOT NULL`, [memberIds]),
                client.query(`
          SELECT u.id, u.name, u.dupr_rating, COUNT(g.id) AS games_count
          FROM ${s}.users u
          JOIN ${s}.games g ON u.id = ANY(g.participant_ids)
          WHERE g.club_id=$1 AND u.id = ANY($2::text[])
          GROUP BY u.id, u.name, u.dupr_rating
          ORDER BY games_count DESC
          LIMIT 5`, [req.params.clubId, memberIds])
            ]);
            return res.json({
                analytics: {
                    memberCount: memberIds.length,
                    sessionCount: parseInt(sessionsRes.rows[0].count) || 0,
                    totalGames: parseInt(gamesRes.rows[0].count) || 0,
                    avgDuprRating: ratingRes.rows[0].avg ? parseFloat(parseFloat(ratingRes.rows[0].avg).toFixed(2)) : undefined,
                    topPlayers: topRes.rows.map((r) => ({
                        id: r.id, name: r.name,
                        duprRating: r.dupr_rating ? parseFloat(r.dupr_rating) : undefined,
                        gamesPlayed: parseInt(r.games_count) || 0
                    }))
                }
            });
        }
        finally {
            client.release();
        }
    });
    // ── User rating update ────────────────────────────────────────────────────
    app.patch("/users/:id/rating", async (req, res) => {
        const bodySchema = z.object({ userId: z.string(), duprRating: z.number().min(0).max(8).optional() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        if (parsed.data.userId !== req.params.id) {
            return res.status(403).json({ message: "You can only update your own rating." });
        }
        const client = await pool.connect();
        try {
            const result = await client.query(`UPDATE ${s}.users SET dupr_rating=$1 WHERE id=$2 RETURNING *`, [parsed.data.duprRating ?? null, req.params.id]);
            if (result.rows.length === 0)
                return res.status(404).json({ message: "User not found." });
            return res.json({ user: rowToUser(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.post("/clubs/:clubId/invite", async (req, res) => {
        const bodySchema = z.object({ invitedBy: z.string(), userId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid invite payload." });
        const { invitedBy, userId } = parsed.data;
        const client = await pool.connect();
        try {
            const clubRes = await client.query(`SELECT member_ids FROM ${s}.clubs WHERE id=$1`, [req.params.clubId]);
            if (clubRes.rows.length === 0)
                return res.status(404).json({ message: "Club not found." });
            if ((clubRes.rows[0].member_ids ?? []).includes(userId)) {
                return res.status(409).json({ message: "User is already a member." });
            }
            const existing = await client.query(`SELECT id FROM ${s}.club_invites WHERE club_id=$1 AND user_id=$2 AND status='PENDING'`, [req.params.clubId, userId]);
            if (existing.rows.length > 0)
                return res.status(409).json({ message: "Invite already sent." });
            const id = `ci_${nanoid(8)}`;
            await client.query(`INSERT INTO ${s}.club_invites (id, club_id, invited_by, user_id) VALUES ($1,$2,$3,$4)`, [id, req.params.clubId, invitedBy, userId]);
            return res.status(201).json({ inviteId: id });
        }
        finally {
            client.release();
        }
    });
    // ── Club Invites ──────────────────────────────────────────────────────────
    app.get("/club-invites/:userId", async (req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT ci.id, ci.club_id, ci.status, ci.created_at,
                c.name  AS club_name,
                u.id    AS invited_by_id,
                u.name  AS invited_by_name
         FROM ${s}.club_invites ci
         JOIN ${s}.clubs c ON c.id = ci.club_id
         JOIN ${s}.users u ON u.id = ci.invited_by
         WHERE ci.user_id=$1 AND ci.status='PENDING'
         ORDER BY ci.created_at DESC`, [req.params.userId]);
            return res.json({
                invites: result.rows.map((r) => ({
                    id: r.id,
                    clubId: r.club_id,
                    clubName: r.club_name,
                    invitedById: r.invited_by_id,
                    invitedByName: r.invited_by_name,
                    status: r.status,
                    createdAt: r.created_at
                }))
            });
        }
        finally {
            client.release();
        }
    });
    app.post("/club-invites/:inviteId/accept", async (req, res) => {
        const client = await pool.connect();
        try {
            const inv = await client.query(`SELECT * FROM ${s}.club_invites WHERE id=$1`, [req.params.inviteId]);
            if (inv.rows.length === 0)
                return res.status(404).json({ message: "Invite not found." });
            if (inv.rows[0].status !== "PENDING")
                return res.status(400).json({ message: "Invite is no longer pending." });
            const { club_id, user_id } = inv.rows[0];
            await Promise.all([
                client.query(`UPDATE ${s}.clubs SET member_ids = array_append(member_ids, $1) WHERE id=$2 AND NOT ($1 = ANY(member_ids))`, [user_id, club_id]),
                client.query(`UPDATE ${s}.club_invites SET status='ACCEPTED' WHERE id=$1`, [req.params.inviteId])
            ]);
            return res.json({ message: "Joined club." });
        }
        finally {
            client.release();
        }
    });
    app.post("/club-invites/:inviteId/decline", async (req, res) => {
        const client = await pool.connect();
        try {
            const inv = await client.query(`SELECT id FROM ${s}.club_invites WHERE id=$1`, [req.params.inviteId]);
            if (inv.rows.length === 0)
                return res.status(404).json({ message: "Invite not found." });
            await client.query(`UPDATE ${s}.club_invites SET status='DECLINED' WHERE id=$1`, [req.params.inviteId]);
            return res.json({ message: "Invite declined." });
        }
        finally {
            client.release();
        }
    });
    // ── Games ─────────────────────────────────────────────────────────────────
    app.post("/games", async (req, res) => {
        const bodySchema = z.object({
            createdBy: z.string(),
            type: z.enum(["REC", "DUPR"]),
            format: z.enum(["SINGLES", "DOUBLES", "MIXED"]),
            participantIds: z.array(z.string()).min(2),
            tournamentId: z.string().optional(),
            clubId: z.string().optional(),
            score: z.string().min(1)
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid game payload." });
        const { createdBy, type, format, participantIds, tournamentId, clubId, score } = parsed.data;
        const client = await pool.connect();
        try {
            const id = `g_${nanoid(8)}`;
            const result = await client.query(`INSERT INTO ${s}.games (id, type, format, tournament_id, club_id, created_by, participant_ids, score, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()) RETURNING *`, [id, type, format, tournamentId ?? null, clubId ?? null, createdBy, participantIds, score]);
            return res.status(201).json({ game: rowToGame(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.get("/games", async (_req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT * FROM ${s}.games ORDER BY created_at DESC`);
            return res.json({ games: result.rows.map(rowToGame) });
        }
        finally {
            client.release();
        }
    });
    // ── Tournaments ───────────────────────────────────────────────────────────
    app.post("/tournaments", async (req, res) => {
        const divisionSchema = z.object({
            eventType: z.string().min(1),
            skillLevel: z.string().default("OPEN"),
            ageBracket: z.enum(["OPEN", "YOUNG", "SENIOR"]).default("OPEN")
        });
        const bodySchema = z.object({
            createdBy: z.string(),
            name: z.string().min(2),
            events: z.array(divisionSchema).min(1),
            format: z.enum(["ROUND_ROBIN", "DOUBLE_ELIMINATION", "WATERFALL"]).optional().default("ROUND_ROBIN"),
            maxTeams: z.number().optional(),
            location: z.string().optional(),
            startDate: z.string().optional(),
            endDate: z.string().optional(),
            registrationStartDate: z.string().optional(),
            registrationEndDate: z.string().optional(),
            withdrawDeadline: z.string().optional(),
            description: z.string().optional(),
            roundRobinType: z.enum(["FIXED", "SWITCH"]).optional().default("FIXED"),
            clubId: z.string().optional(),
            isDuprReported: z.boolean().optional().default(false)
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid tournament payload." });
        const { createdBy, name, events, format, maxTeams, location, startDate, endDate, registrationStartDate, registrationEndDate, withdrawDeadline, description, roundRobinType, clubId, isDuprReported } = parsed.data;
        const eventTypeSummary = [...new Set(events.map(e => e.eventType))].join(",");
        const client = await pool.connect();
        try {
            const id = `t_${nanoid(8)}`;
            const result = await client.query(`INSERT INTO ${s}.tournaments
           (id, name, event_type, format, max_teams, location, start_date, end_date, registration_start_date, registration_end_date, withdraw_deadline, description, round_robin_type, club_id, created_by, participant_ids, status, is_dupr_reported, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'{}','PLANNED',$16,now()) RETURNING *`, [id, name, eventTypeSummary, format, maxTeams ?? null, location ?? null, startDate ?? null, endDate ?? null, registrationStartDate ?? null, registrationEndDate ?? null, withdrawDeadline ?? null, description ?? null, roundRobinType ?? "FIXED", clubId ?? null, createdBy, isDuprReported ?? false]);
            // Insert divisions
            for (const ev of events) {
                const eid = `te_${nanoid(8)}`;
                await client.query(`INSERT INTO ${s}.tournament_events (id, tournament_id, event_type, skill_level, age_bracket) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [eid, id, ev.eventType, ev.skillLevel, ev.ageBracket]);
            }
            return res.status(201).json({ tournament: rowToTournament(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.get("/tournaments/:id/dupr-export.csv", async (req, res) => {
        const tournamentId = req.params.id;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [tournamentId]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const tournament = rowToTournament(tRes.rows[0]);
            const gamesRes = await client.query(`SELECT * FROM ${s}.games WHERE tournament_id=$1 AND type='DUPR' ORDER BY created_at ASC`, [tournamentId]);
            if (gamesRes.rows.length === 0) {
                return res.status(400).json({
                    message: "No DUPR games found for this tournament. Log DUPR games with tournamentId first."
                });
            }
            const games = gamesRes.rows.map(rowToGame);
            const playerIds = [...new Set(games.flatMap((game) => game.participantIds))];
            const usersRes = await client.query(`SELECT id, name, dupr_id, external_id FROM ${s}.users WHERE id = ANY($1::text[])`, [playerIds]);
            const usersById = Object.fromEntries(usersRes.rows.map((row) => [row.id, rowToUser(row)]));
            const rows = buildDuprCsvRows({
                tournamentName: tournament.name,
                games,
                usersById
            });
            const csv = toDuprCsv(rows);
            const includeHeader = req.query.includeHeader === "1";
            const payload = includeHeader ? csv : `${csv.split("\n").slice(1).join("\n").trimEnd()}\n`;
            const safeTournamentName = tournament.name.replace(/[^a-z0-9]+/gi, "-").replace(/(^-|-$)/g, "").toLowerCase();
            res.setHeader("Content-Type", "text/csv; charset=utf-8");
            res.setHeader("Content-Disposition", `attachment; filename="dupr-${safeTournamentName || tournamentId}.csv"`);
            return res.status(200).send(payload);
        }
        finally {
            client.release();
        }
    });
    app.get("/tournaments", async (_req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT * FROM ${s}.tournaments ORDER BY created_at DESC`);
            return res.json({ tournaments: result.rows.map(rowToTournament) });
        }
        finally {
            client.release();
        }
    });
    app.get("/tournaments/:id", async (req, res) => {
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const tournament = rowToTournament(tRes.rows[0]);
            const [regsRes, matchesRes, placementsRes, eventsRes] = await Promise.all([
                client.query(`
          SELECT tr.*,
            p.name  AS player_name,  p.email  AS player_email,  p.phone  AS player_phone,
            pa.name AS partner_name, pa.email AS partner_email
          FROM ${s}.tournament_registrations tr
          JOIN ${s}.users p  ON p.id  = tr.player_id
          LEFT JOIN ${s}.users pa ON pa.id = tr.partner_id
          WHERE tr.tournament_id=$1
          ORDER BY tr.registered_at ASC`, [req.params.id]),
                client.query(`
          SELECT * FROM ${s}.tournament_matches
          WHERE tournament_id=$1
          ORDER BY tournament_event_id NULLS LAST, round_number ASC, match_number ASC`, [req.params.id]),
                client.query(`
          SELECT * FROM ${s}.tournament_placements
          WHERE tournament_id=$1
          ORDER BY position ASC`, [req.params.id]),
                client.query(`
          SELECT * FROM ${s}.tournament_events
          WHERE tournament_id=$1
          ORDER BY event_type, skill_level`, [req.params.id])
            ]);
            const registrations = regsRes.rows.map((r) => ({
                id: r.id,
                tournamentId: r.tournament_id,
                tournamentEventId: r.tournament_event_id ?? undefined,
                playerId: r.player_id,
                playerName: r.player_name,
                playerEmail: r.player_email ?? undefined,
                playerPhone: r.player_phone ?? undefined,
                partnerId: r.partner_id ?? undefined,
                partnerName: r.partner_name ?? undefined,
                teamName: r.team_name ?? undefined,
                playerDuprRating: r.player_dupr_rating != null ? parseFloat(r.player_dupr_rating) : undefined,
                partnerDuprId: r.partner_dupr_id ?? undefined,
                partnerDuprRating: r.partner_dupr_rating != null ? parseFloat(r.partner_dupr_rating) : undefined,
                status: r.status,
                registeredAt: r.registered_at
            }));
            const placements = placementsRes.rows.map((r) => ({
                id: r.id, position: r.position, playerIds: r.player_ids ?? [],
                label: r.label ?? undefined, note: r.note ?? undefined,
                eventId: r.event_id ?? undefined,
                subDivisionId: r.sub_division_id ?? undefined
            }));
            const tournamentEvents = eventsRes.rows.map(rowToTournamentEvent);
            const [groupsRes, subDivsRes] = await Promise.all([
                client.query(`
          SELECT g.id, g.tournament_id, g.event_id, g.name,
            COALESCE(ARRAY_AGG(gm.registration_id ORDER BY gm.created_at) FILTER (WHERE gm.registration_id IS NOT NULL), '{}') AS member_registration_ids
          FROM ${s}.tournament_groups g
          LEFT JOIN ${s}.tournament_group_members gm ON gm.group_id = g.id
          WHERE g.tournament_id=$1
          GROUP BY g.id ORDER BY g.name
        `, [req.params.id]),
                client.query(`
          SELECT sd.id, sd.tournament_id, sd.event_id, sd.tier,
            COALESCE(JSON_AGG(JSON_BUILD_OBJECT('registrationId', sdm.registration_id, 'seed', sdm.seed) ORDER BY sdm.seed) FILTER (WHERE sdm.registration_id IS NOT NULL), '[]') AS members
          FROM ${s}.tournament_sub_divisions sd
          LEFT JOIN ${s}.tournament_sub_division_members sdm ON sdm.sub_division_id = sd.id
          WHERE sd.tournament_id=$1
          GROUP BY sd.id ORDER BY sd.tier
        `, [req.params.id])
            ]);
            const groups = groupsRes.rows.map((r) => ({
                id: r.id,
                tournamentId: r.tournament_id,
                eventId: r.event_id,
                name: r.name,
                memberRegistrationIds: r.member_registration_ids ?? []
            }));
            const subDivisions = subDivsRes.rows.map((r) => ({
                id: r.id,
                tournamentId: r.tournament_id,
                eventId: r.event_id,
                tier: r.tier,
                members: r.members ?? []
            }));
            return res.json({ tournament: { ...tournament, registrations, matches: matchesRes.rows.map(rowToMatch), placements, events: tournamentEvents, groups, subDivisions } });
        }
        finally {
            client.release();
        }
    });
    // ── Shared helper: recreate groups with same count/names after roster change ─
    async function autoRecreateGroups(client, tournamentId, eventId) {
        const existing = await client.query(`SELECT id, name FROM ${s}.tournament_groups WHERE tournament_id=$1 AND event_id=$2 ORDER BY name`, [tournamentId, eventId]);
        if (existing.rows.length === 0)
            return; // no groups yet — nothing to recreate
        const groupCount = existing.rows.length;
        const names = existing.rows.map((r) => r.name);
        for (const g of existing.rows) {
            await client.query(`DELETE FROM ${s}.tournament_group_members WHERE group_id=$1`, [g.id]);
            await client.query(`DELETE FROM ${s}.tournament_matches WHERE group_id=$1`, [g.id]);
        }
        await client.query(`DELETE FROM ${s}.tournament_groups WHERE tournament_id=$1 AND event_id=$2`, [tournamentId, eventId]);
        const evRes = await client.query(`SELECT event_type FROM ${s}.tournament_events WHERE id=$1`, [eventId]);
        const isDoubles = (evRes.rows[0]?.event_type ?? "").includes("DOUBLES");
        const created = [];
        for (let i = 0; i < groupCount; i++) {
            const gId = `tg_${nanoid(8)}`;
            await client.query(`INSERT INTO ${s}.tournament_groups (id, tournament_id, event_id, name) VALUES ($1,$2,$3,$4)`, [gId, tournamentId, eventId, names[i]]);
            created.push({ id: gId });
        }
        const regsRes = await client.query(`SELECT tr.id, tr.player_dupr_rating, u.dupr_rating AS user_dupr_rating
       FROM ${s}.tournament_registrations tr
       LEFT JOIN ${s}.users u ON tr.player_id = u.id
       WHERE tr.tournament_id=$1 AND tr.tournament_event_id=$2 AND tr.status='CONFIRMED'${isDoubles ? " AND tr.partner_id IS NOT NULL" : ""}`, [tournamentId, eventId]);
        const allRegs = regsRes.rows.map((r) => ({
            id: r.id,
            rating: r.player_dupr_rating != null ? parseFloat(r.player_dupr_rating)
                : r.user_dupr_rating != null ? parseFloat(r.user_dupr_rating)
                    : null
        }));
        const rated = allRegs.filter(r => r.rating !== null && r.rating > 0).sort((a, b) => b.rating - a.rating);
        const unrated = allRegs.filter(r => r.rating === null || r.rating <= 0);
        function snakeIdx(pos) {
            const round = Math.floor(pos / groupCount);
            const posInRound = pos % groupCount;
            return round % 2 === 0 ? posInRound : groupCount - 1 - posInRound;
        }
        // Single snake-draft pass over the combined list so even splits stay even
        const assignments = [];
        [...rated, ...unrated].forEach((r, i) => assignments.push({ regId: r.id, groupIdx: snakeIdx(i) }));
        for (const { regId, groupIdx } of assignments) {
            await client.query(`INSERT INTO ${s}.tournament_group_members (id, group_id, registration_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [`tgm_${nanoid(8)}`, created[groupIdx].id, regId]);
        }
    }
    // ── Tournament registrations ──────────────────────────────────────────────
    app.post("/tournaments/:id/register", async (req, res) => {
        const bodySchema = z.object({
            userId: z.string(),
            tournamentEventId: z.string().optional(),
            partnerId: z.string().optional(),
            duprId: z.string().optional(),
            duprRating: z.number().min(0).max(8).optional(),
            partnerDuprId: z.string().optional(),
            partnerDuprRating: z.number().min(0).max(8).optional(),
            teamName: z.string().min(1).max(60).optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid registration payload." });
        const { userId, tournamentEventId, partnerId, duprId, duprRating, partnerDuprId, partnerDuprRating, teamName } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const isDuprReported = tRes.rows[0].is_dupr_reported ?? false;
            // Block self-registration when organizer has closed registration
            if (tRes.rows[0].registration_closed) {
                return res.status(403).json({ message: "Registration is currently closed for this tournament." });
            }
            // Club-linked tournaments: only members may register
            const tournamentClubId = tRes.rows[0].club_id;
            if (tournamentClubId) {
                const clubRes = await client.query(`SELECT member_ids FROM ${s}.clubs WHERE id=$1`, [tournamentClubId]);
                if (clubRes.rows.length === 0)
                    return res.status(404).json({ message: "Tournament club not found." });
                if (!(clubRes.rows[0].member_ids ?? []).includes(userId)) {
                    return res.status(403).json({ message: "You must be a member of this club to register for this tournament." });
                }
            }
            // Determine if event is doubles from the specific division
            let isDoubles = false;
            let newEventType = null;
            let newAgeBracket = null;
            if (tournamentEventId) {
                const evRes = await client.query(`SELECT event_type, age_bracket FROM ${s}.tournament_events WHERE id=$1`, [tournamentEventId]);
                if (evRes.rows.length === 0)
                    return res.status(404).json({ message: "Tournament division not found." });
                newEventType = evRes.rows[0].event_type;
                newAgeBracket = evRes.rows[0].age_bracket;
                isDoubles = newEventType.includes("DOUBLES");
            }
            const existing = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND player_id=$2 AND (tournament_event_id=$3 OR (tournament_event_id IS NULL AND $3::text IS NULL))`, [req.params.id, userId, tournamentEventId ?? null]);
            if (existing.rows.length > 0)
                return res.status(409).json({ message: "Already registered for this division." });
            // Also prevent registering if already a partner in the same division
            const partnerConflict = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND partner_id=$2 AND (tournament_event_id=$3 OR (tournament_event_id IS NULL AND $3::text IS NULL))`, [req.params.id, userId, tournamentEventId ?? null]);
            if (partnerConflict.rows.length > 0)
                return res.status(409).json({ message: "Already enrolled in this division as a partner — cannot register again in the same division." });
            // Category conflict: only one event of each category type per player per tournament
            // SINGLES, DOUBLES (MEN/WOMEN), and MIXED_DOUBLES are treated as separate categories
            const getCategory = (t) => {
                const u = t.toUpperCase();
                if (u === "MIXED_DOUBLES")
                    return "MIXED_DOUBLES";
                if (u.includes("SINGLES"))
                    return "SINGLES";
                if (u.includes("DOUBLES"))
                    return "DOUBLES";
                return null;
            };
            if (newEventType) {
                const newCategory = getCategory(newEventType);
                if (newCategory) {
                    const allRegs = await client.query(`SELECT te.event_type FROM ${s}.tournament_registrations tr
             JOIN ${s}.tournament_events te ON tr.tournament_event_id = te.id
             WHERE tr.tournament_id=$1 AND tr.player_id=$2`, [req.params.id, userId]);
                    for (const reg of allRegs.rows) {
                        const existingType = reg.event_type;
                        if (getCategory(existingType) === newCategory && existingType !== newEventType) {
                            const label = newCategory === "SINGLES" ? "singles" : "doubles";
                            return res.status(409).json({
                                message: `Already registered for a ${label} event (${existingType.replace(/_/g, " ")}). Only one ${label} type allowed per tournament.`
                            });
                        }
                    }
                }
            }
            // Same event type + same age group but different skill level is not allowed
            if (newEventType && newAgeBracket && tournamentEventId) {
                const typeAgeConflict = await client.query(`SELECT tr.id FROM ${s}.tournament_registrations tr
           JOIN ${s}.tournament_events te ON te.id = tr.tournament_event_id
           WHERE tr.tournament_id=$1 AND tr.player_id=$2
           AND te.event_type=$3 AND te.age_bracket=$4
           AND tr.tournament_event_id != $5`, [req.params.id, userId, newEventType, newAgeBracket, tournamentEventId]);
                if (typeAgeConflict.rows.length > 0)
                    return res.status(409).json({ message: "Already registered for this event type and age group with a different skill level." });
            }
            // Partner conflict: partner must not already be in the same category + age bracket
            if (partnerId && newEventType) {
                const partnerInfo = await client.query(`SELECT name, email, phone FROM ${s}.users WHERE id=$1`, [partnerId]);
                const pName = partnerInfo.rows[0]?.name ?? null;
                const pEmail = partnerInfo.rows[0]?.email ?? null;
                const pPhone = partnerInfo.rows[0]?.phone ?? null;
                const samePersonRes = await client.query(`SELECT id FROM ${s}.users
           WHERE id = $1
              OR ($2::text IS NOT NULL AND LOWER(TRIM(email)) = LOWER(TRIM($2)))
              OR ($3::text IS NOT NULL AND phone = $3)
              OR ($4::text IS NOT NULL AND LOWER(TRIM(name)) = LOWER(TRIM($4)))`, [partnerId, pEmail, pPhone, pName]);
                const personIds = samePersonRes.rows.map((r) => r.id);
                const effectiveAgeBracket = newAgeBracket ?? 'OPEN';
                const partnerCategory = getCategory(newEventType);
                for (const pid of personIds) {
                    const conflict = await client.query(`SELECT tr.id FROM ${s}.tournament_registrations tr
             LEFT JOIN ${s}.tournament_events te ON te.id = tr.tournament_event_id
             WHERE tr.tournament_id = $1
               AND (tr.player_id = $2 OR tr.partner_id = $2)
               AND (
                 tr.tournament_event_id IS NULL
                 OR (
                   COALESCE(te.age_bracket, 'OPEN') = $3
                   AND (
                     ($4 = 'MIXED_DOUBLES' AND te.event_type = 'MIXED_DOUBLES')
                     OR ($4 = 'DOUBLES'       AND te.event_type LIKE '%DOUBLES%' AND te.event_type <> 'MIXED_DOUBLES')
                     OR ($4 = 'SINGLES'       AND te.event_type LIKE '%SINGLES%')
                   )
                 )
               )`, [req.params.id, pid, effectiveAgeBracket, partnerCategory]);
                    if (conflict.rows.length > 0)
                        return res.status(409).json({ message: "Partner is already registered for this division with another player." });
                }
            }
            // DUPR-reported tournaments require DUPR ID + rating
            if (isDuprReported) {
                if (!duprId)
                    return res.status(400).json({ message: "DUPR ID is required for this tournament." });
                if (duprRating === undefined)
                    return res.status(400).json({ message: "Your DUPR rating is required for this tournament." });
                if (partnerId) {
                    if (!partnerDuprId)
                        return res.status(400).json({ message: "Partner's DUPR ID is required for this tournament." });
                    if (partnerDuprRating === undefined)
                        return res.status(400).json({ message: "Partner's DUPR rating is required for this tournament." });
                }
            }
            if (teamName) {
                const nameCheck = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND lower(team_name)=lower($2)`, [req.params.id, teamName]);
                if (nameCheck.rows.length > 0)
                    return res.status(409).json({ message: "Team name already taken in this tournament. Choose a different name." });
            }
            if (duprId) {
                await client.query(`UPDATE ${s}.users SET dupr_id = $1 WHERE id = $2`, [duprId, userId]);
            }
            if (duprRating !== undefined && newEventType) {
                const ratingCol = newEventType.includes("MIXED") ? "dupr_rating_mixed"
                    : newEventType.includes("DOUBLES") ? "dupr_rating_doubles"
                        : "dupr_rating_singles";
                await client.query(`UPDATE ${s}.users SET ${ratingCol} = $1 WHERE id = $2`, [duprRating, userId]);
            }
            if (partnerDuprId && partnerId) {
                await client.query(`UPDATE ${s}.users SET dupr_id = $1 WHERE id = $2`, [partnerDuprId, partnerId]);
            }
            const status = "CONFIRMED";
            const regId = `tr_${nanoid(8)}`;
            await client.query(`INSERT INTO ${s}.tournament_registrations (id, tournament_id, tournament_event_id, player_id, partner_id, status, team_name, player_dupr_rating, partner_dupr_id, partner_dupr_rating) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [regId, req.params.id, tournamentEventId ?? null, userId, partnerId ?? null, status, teamName ?? null, duprRating ?? null, partnerDuprId ?? null, partnerDuprRating ?? null]);
            await client.query(`UPDATE ${s}.tournaments SET participant_ids = array_append(participant_ids, $1) WHERE id=$2 AND NOT ($1 = ANY(participant_ids))`, [userId, req.params.id]);
            // Auto-recreate groups if they already exist for this division
            if (tournamentEventId) {
                const shouldRecreate = !isDoubles || !!partnerId; // singles: always; doubles: only when team is complete
                if (shouldRecreate) {
                    await autoRecreateGroups(client, req.params.id, tournamentEventId);
                }
            }
            return res.status(201).json({ message: "Registered.", registrationId: regId });
        }
        catch (err) {
            if (err?.code === '23505')
                return res.status(409).json({ message: "Already registered for this tournament." });
            throw err;
        }
        finally {
            client.release();
        }
    });
    // ── Update team name ─────────────────────────────────────────────────────
    app.patch("/tournaments/:id/registrations/:regId/team-name", async (req, res) => {
        const body = z.object({ userId: z.string(), teamName: z.string().min(1).max(60) }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { userId, teamName } = body.data;
        const client = await pool.connect();
        try {
            const [regRes, tRes] = await Promise.all([
                client.query(`SELECT * FROM ${s}.tournament_registrations WHERE id=$1 AND tournament_id=$2`, [req.params.regId, req.params.id]),
                client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id])
            ]);
            if (regRes.rows.length === 0)
                return res.status(404).json({ message: "Registration not found." });
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const reg = regRes.rows[0], t = tRes.rows[0];
            const isOrganizer = t.created_by === userId;
            const isPlayer = reg.player_id === userId || reg.partner_id === userId;
            if (!isOrganizer && !isPlayer)
                return res.status(403).json({ message: "Not authorized." });
            if (!isOrganizer) {
                if (t.registration_end_date && new Date() > new Date(t.registration_end_date)) {
                    return res.status(403).json({ message: "Registration period has closed." });
                }
            }
            else {
                const mRes = await client.query(`SELECT id FROM ${s}.tournament_matches WHERE tournament_id=$1 LIMIT 1`, [req.params.id]);
                if (mRes.rows.length > 0)
                    return res.status(403).json({ message: "Cannot update team name after schedule has been generated." });
            }
            const nameCheck = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND lower(team_name)=lower($2) AND id<>$3`, [req.params.id, teamName, req.params.regId]);
            if (nameCheck.rows.length > 0)
                return res.status(409).json({ message: "Team name already taken in this tournament." });
            await client.query(`UPDATE ${s}.tournament_registrations SET team_name=$1 WHERE id=$2`, [teamName, req.params.regId]);
            return res.json({ message: "Team name updated." });
        }
        finally {
            client.release();
        }
    });
    // ── Pair solo players (organizer only) ────────────────────────────────────
    app.post("/tournaments/:id/pair-solo", async (req, res) => {
        const body = z.object({
            organizerId: z.string(), reg1Id: z.string(), reg2Id: z.string(),
            teamName: z.string().min(1).max(60).optional()
        }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, reg1Id, reg2Id, teamName } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Only the organizer can pair solo players." });
            const [r1, r2] = await Promise.all([
                client.query(`SELECT * FROM ${s}.tournament_registrations WHERE id=$1 AND tournament_id=$2`, [reg1Id, req.params.id]),
                client.query(`SELECT * FROM ${s}.tournament_registrations WHERE id=$1 AND tournament_id=$2`, [reg2Id, req.params.id])
            ]);
            if (r1.rows.length === 0 || r2.rows.length === 0)
                return res.status(404).json({ message: "Registration not found." });
            const reg1 = r1.rows[0], reg2 = r2.rows[0];
            if (reg1.partner_id || reg2.partner_id)
                return res.status(400).json({ message: "One or both players already have a partner." });
            if (reg1.player_id === reg2.player_id)
                return res.status(400).json({ message: "Cannot pair a player with themselves." });
            if (teamName) {
                const nameCheck = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND lower(team_name)=lower($2)`, [req.params.id, teamName]);
                if (nameCheck.rows.length > 0)
                    return res.status(409).json({ message: "Team name already taken." });
            }
            await client.query(`UPDATE ${s}.tournament_registrations SET partner_id=$1, status='CONFIRMED', team_name=COALESCE($2, team_name) WHERE id=$3`, [reg2.player_id, teamName ?? null, reg1Id]);
            await client.query(`DELETE FROM ${s}.tournament_registrations WHERE id=$1`, [reg2Id]);
            await client.query(`UPDATE ${s}.tournament_group_members SET registration_id=$1 WHERE registration_id=$2`, [reg1Id, reg2Id]);
            // Auto-recreate groups for this division now that a new team is formed
            if (reg1.tournament_event_id) {
                await autoRecreateGroups(client, req.params.id, reg1.tournament_event_id);
            }
            return res.json({ message: "Players paired.", registrationId: reg1Id });
        }
        finally {
            client.release();
        }
    });
    // ── Organizer update team members ────────────────────────────────────────
    app.patch("/tournaments/:id/registrations/:regId/members", async (req, res) => {
        const body = z.object({
            organizerId: z.string(),
            playerId: z.string().optional(),
            partnerId: z.string().nullable().optional(),
        }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, playerId, partnerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Only the organizer can update team members." });
            const regRes = await client.query(`SELECT * FROM ${s}.tournament_registrations WHERE id=$1 AND tournament_id=$2`, [req.params.regId, req.params.id]);
            if (regRes.rows.length === 0)
                return res.status(404).json({ message: "Registration not found." });
            const reg = regRes.rows[0];
            const oldPlayerId = reg.player_id;
            const oldPartnerId = reg.partner_id;
            const newPlayerId = playerId ?? oldPlayerId;
            const newPartnerId = partnerId === undefined ? oldPartnerId : partnerId;
            if (newPlayerId === newPartnerId)
                return res.status(400).json({ message: "Player and partner cannot be the same person." });
            await client.query(`UPDATE ${s}.tournament_registrations SET player_id=$1, partner_id=$2 WHERE id=$3`, [newPlayerId, newPartnerId, req.params.regId]);
            const removedIds = [];
            const addedIds = [];
            if (newPlayerId !== oldPlayerId) {
                removedIds.push(oldPlayerId);
                addedIds.push(newPlayerId);
            }
            if (newPartnerId !== oldPartnerId) {
                if (oldPartnerId)
                    removedIds.push(oldPartnerId);
                if (newPartnerId)
                    addedIds.push(newPartnerId);
            }
            for (const pid of removedIds) {
                const otherRegs = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND (player_id=$2 OR partner_id=$2) AND id<>$3`, [req.params.id, pid, req.params.regId]);
                if (otherRegs.rows.length === 0) {
                    await client.query(`UPDATE ${s}.tournaments SET participant_ids=array_remove(participant_ids, $1) WHERE id=$2`, [pid, req.params.id]);
                }
            }
            for (const pid of addedIds) {
                await client.query(`UPDATE ${s}.tournaments SET participant_ids=array_append(participant_ids, $1) WHERE id=$2 AND NOT ($1=ANY(participant_ids))`, [pid, req.params.id]);
            }
            // Auto-recreate groups when a partner is assigned (team becomes complete)
            const eventId = reg.tournament_event_id ?? null;
            if (eventId && !oldPartnerId && newPartnerId) {
                await autoRecreateGroups(client, req.params.id, eventId);
            }
            return res.json({ message: "Team members updated." });
        }
        finally {
            client.release();
        }
    });
    // ── Organizer registers another player ───────────────────────────────────
    app.post("/tournaments/:id/register-player", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            targetUserId: z.string(),
            tournamentEventId: z.string().optional(),
            partnerId: z.string().optional(),
            duprId: z.string().optional(),
            duprRating: z.number().min(0).max(8).optional(),
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, targetUserId, tournamentEventId, partnerId, duprId, duprRating } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const tournament = rowToTournament(tRes.rows[0]);
            if (tournament.createdBy !== organizerId)
                return res.status(403).json({ message: "Only the organizer can register players." });
            let isDoubles = false;
            let newEventType = null;
            let newAgeBracket = null;
            if (tournamentEventId) {
                const evRes = await client.query(`SELECT event_type, age_bracket FROM ${s}.tournament_events WHERE id=$1`, [tournamentEventId]);
                if (evRes.rows.length === 0)
                    return res.status(404).json({ message: "Division not found." });
                newEventType = evRes.rows[0].event_type;
                newAgeBracket = evRes.rows[0].age_bracket;
                isDoubles = newEventType.includes("DOUBLES");
            }
            const existing = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND player_id=$2 AND (tournament_event_id=$3 OR (tournament_event_id IS NULL AND $3::text IS NULL))`, [req.params.id, targetUserId, tournamentEventId ?? null]);
            if (existing.rows.length > 0)
                return res.status(409).json({ message: "Player already registered for this division." });
            const getCategory = (t) => {
                const u = t.toUpperCase();
                if (u === "MIXED_DOUBLES")
                    return "MIXED_DOUBLES";
                if (u.includes("SINGLES"))
                    return "SINGLES";
                if (u.includes("DOUBLES"))
                    return "DOUBLES";
                return null;
            };
            if (newEventType) {
                const newCategory = getCategory(newEventType);
                if (newCategory) {
                    const allRegs = await client.query(`SELECT te.event_type FROM ${s}.tournament_registrations tr JOIN ${s}.tournament_events te ON tr.tournament_event_id = te.id WHERE tr.tournament_id=$1 AND tr.player_id=$2`, [req.params.id, targetUserId]);
                    for (const reg of allRegs.rows) {
                        if (getCategory(reg.event_type) === newCategory && reg.event_type !== newEventType) {
                            const label = newCategory === "MIXED_DOUBLES" ? "mixed doubles" : newCategory === "SINGLES" ? "singles" : "doubles";
                            return res.status(409).json({ message: `Player already registered for a ${label} event (${reg.event_type.replace(/_/g, " ")}).` });
                        }
                    }
                }
            }
            // Same event type + same age group but different skill level is not allowed
            if (newEventType && newAgeBracket && tournamentEventId) {
                const typeAgeConflict = await client.query(`SELECT tr.id FROM ${s}.tournament_registrations tr
           JOIN ${s}.tournament_events te ON te.id = tr.tournament_event_id
           WHERE tr.tournament_id=$1 AND tr.player_id=$2
           AND te.event_type=$3 AND te.age_bracket=$4
           AND tr.tournament_event_id != $5`, [req.params.id, targetUserId, newEventType, newAgeBracket, tournamentEventId]);
                if (typeAgeConflict.rows.length > 0)
                    return res.status(409).json({ message: "Player already registered for this event type and age group with a different skill level." });
            }
            // Partner conflict: partner must not already be in same event type + age bracket.
            // Step 1 – find every user ID that could represent this person (duplicate accounts).
            // Step 2 – see if any of those IDs is already registered for this event type.
            if (partnerId && newEventType) {
                const partnerInfo = await client.query(`SELECT name, email, phone FROM ${s}.users WHERE id=$1`, [partnerId]);
                const pName = partnerInfo.rows[0]?.name ?? null;
                const pEmail = partnerInfo.rows[0]?.email ?? null;
                const pPhone = partnerInfo.rows[0]?.phone ?? null;
                // Collect all user IDs that map to the same person
                const samePersonRes = await client.query(`SELECT id FROM ${s}.users
           WHERE id = $1
              OR ($2::text IS NOT NULL AND LOWER(TRIM(email)) = LOWER(TRIM($2)))
              OR ($3::text IS NOT NULL AND phone = $3)
              OR ($4::text IS NOT NULL AND LOWER(TRIM(name))  = LOWER(TRIM($4)))`, [partnerId, pEmail, pPhone, pName]);
                const personIds = samePersonRes.rows.map((r) => r.id);
                // Check if any of those IDs is already in a registration of the same category + age bracket.
                // Category: MIXED_DOUBLES | DOUBLES (men/women) | SINGLES — mirrors getCategory above.
                const effectiveAgeBracket = newAgeBracket ?? 'OPEN';
                const partnerCategory = getCategory(newEventType); // newEventType is non-null here
                for (const pid of personIds) {
                    const conflict = await client.query(`SELECT tr.id FROM ${s}.tournament_registrations tr
             LEFT JOIN ${s}.tournament_events te ON te.id = tr.tournament_event_id
             WHERE tr.tournament_id = $1
               AND (tr.player_id = $2 OR tr.partner_id = $2)
               AND (
                 tr.tournament_event_id IS NULL
                 OR (
                   COALESCE(te.age_bracket, 'OPEN') = $3
                   AND (
                     ($4 = 'MIXED_DOUBLES' AND te.event_type = 'MIXED_DOUBLES')
                     OR ($4 = 'DOUBLES'       AND te.event_type LIKE '%DOUBLES%' AND te.event_type <> 'MIXED_DOUBLES')
                     OR ($4 = 'SINGLES'       AND te.event_type LIKE '%SINGLES%')
                   )
                 )
               )`, [req.params.id, pid, effectiveAgeBracket, partnerCategory]);
                    if (conflict.rows.length > 0)
                        return res.status(409).json({ message: "Partner is already registered for this division with another player." });
                }
            }
            const isDuprReported = tRes.rows[0].is_dupr_reported ?? false;
            if (isDuprReported && tournamentEventId) {
                const targetUser = await client.query(`SELECT dupr_id FROM ${s}.users WHERE id=$1`, [targetUserId]);
                const effectiveDuprId = duprId || (targetUser.rows[0]?.dupr_id ?? null);
                if (!effectiveDuprId)
                    return res.status(400).json({ message: "Player's DUPR ID is required for this tournament." });
                if (duprRating === undefined)
                    return res.status(400).json({ message: "Player's DUPR rating is required for this tournament." });
            }
            if (duprId) {
                await client.query(`UPDATE ${s}.users SET dupr_id=$1 WHERE id=$2`, [duprId, targetUserId]);
            }
            const status = isDoubles && partnerId ? "PENDING_PARTNER" : "CONFIRMED";
            const regId = `tr_${nanoid(8)}`;
            await client.query(`INSERT INTO ${s}.tournament_registrations (id, tournament_id, tournament_event_id, player_id, partner_id, status, player_dupr_rating) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [regId, req.params.id, tournamentEventId ?? null, targetUserId, partnerId ?? null, status, duprRating ?? null]);
            await client.query(`UPDATE ${s}.tournaments SET participant_ids = array_append(participant_ids, $1) WHERE id=$2 AND NOT ($1 = ANY(participant_ids))`, [targetUserId, req.params.id]);
            // Auto-recreate groups if they already exist for this division
            if (tournamentEventId) {
                const shouldRecreate = !isDoubles || !!partnerId;
                if (shouldRecreate) {
                    await autoRecreateGroups(client, req.params.id, tournamentEventId);
                }
            }
            return res.status(201).json({ message: "Player registered.", registrationId: regId });
        }
        catch (err) {
            if (err?.code === '23505')
                return res.status(409).json({ message: "Already registered." });
            throw err;
        }
        finally {
            client.release();
        }
    });
    // ── Player unregister (self) ──────────────────────────────────────────────
    app.delete("/tournaments/:id/registrations/:regId", async (req, res) => {
        const bodySchema = z.object({ userId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "userId required." });
        const { userId } = parsed.data;
        const client = await pool.connect();
        try {
            const regRes = await client.query(`SELECT * FROM ${s}.tournament_registrations WHERE id=$1 AND tournament_id=$2`, [req.params.regId, req.params.id]);
            if (regRes.rows.length === 0)
                return res.status(404).json({ message: "Registration not found." });
            const reg = regRes.rows[0];
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            const tournament = rowToTournament(tRes.rows[0]);
            // Allow: player themselves OR organizer
            if (reg.player_id !== userId && tournament.createdBy !== userId) {
                return res.status(403).json({ message: "Not authorized to withdraw this registration." });
            }
            // Check withdraw deadline (player only — organizer can always withdraw)
            if (reg.player_id === userId && tournament.createdBy !== userId && tournament.withdrawDeadline) {
                const deadline = new Date(tournament.withdrawDeadline);
                if (new Date() > deadline)
                    return res.status(409).json({ message: "Withdraw deadline has passed." });
            }
            await client.query(`DELETE FROM ${s}.tournament_registrations WHERE id=$1`, [req.params.regId]);
            return res.json({ message: "Registration withdrawn." });
        }
        finally {
            client.release();
        }
    });
    // ── Organizer withdraw/update a registration ──────────────────────────────
    app.patch("/tournaments/:id/registrations/:regId", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            status: z.string().optional(),
            tournamentEventId: z.string().nullable().optional(),
            partnerId: z.string().nullable().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, status, tournamentEventId, partnerId } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const tournament = rowToTournament(tRes.rows[0]);
            if (tournament.createdBy !== organizerId)
                return res.status(403).json({ message: "Only organizer can update registrations." });
            const sets = [];
            const vals = [];
            if (status !== undefined) {
                sets.push(`status=$${vals.length + 1}`);
                vals.push(status);
            }
            if (tournamentEventId !== undefined) {
                sets.push(`tournament_event_id=$${vals.length + 1}`);
                vals.push(tournamentEventId);
            }
            if (partnerId !== undefined) {
                sets.push(`partner_id=$${vals.length + 1}`);
                vals.push(partnerId);
            }
            if (sets.length === 0)
                return res.status(400).json({ message: "Nothing to update." });
            vals.push(req.params.regId);
            await client.query(`UPDATE ${s}.tournament_registrations SET ${sets.join(",")} WHERE id=$${vals.length}`, vals);
            return res.json({ message: "Registration updated." });
        }
        finally {
            client.release();
        }
    });
    // ── Tournament groups ─────────────────────────────────────────────────────
    app.post("/tournaments/:id/groups", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            eventId: z.string(),
            groupCount: z.number().int().refine(n => [1, 2, 4, 8].includes(n), { message: "Group count must be 1, 2, 4, or 8." }),
            names: z.array(z.string()).optional(),
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Invalid payload." });
        const { organizerId, eventId, groupCount, names } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Delete existing groups + members for this event (cascade members first)
            const existing = await client.query(`SELECT id FROM ${s}.tournament_groups WHERE tournament_id=$1 AND event_id=$2`, [req.params.id, eventId]);
            for (const g of existing.rows) {
                await client.query(`DELETE FROM ${s}.tournament_group_members WHERE group_id=$1`, [g.id]);
                await client.query(`DELETE FROM ${s}.tournament_matches WHERE group_id=$1`, [g.id]);
            }
            await client.query(`DELETE FROM ${s}.tournament_groups WHERE tournament_id=$1 AND event_id=$2`, [req.params.id, eventId]);
            // Reset groups_finalized when groups are re-created
            await client.query(`UPDATE ${s}.tournament_events SET groups_finalized=FALSE WHERE id=$1`, [eventId]);
            const letters = 'ABCDEFGHIJKLMNOP';
            const created = [];
            for (let i = 0; i < groupCount; i++) {
                const gId = `tg_${nanoid(8)}`;
                const name = names?.[i] ?? `Group ${letters[i]}`;
                await client.query(`INSERT INTO ${s}.tournament_groups (id, tournament_id, event_id, name) VALUES ($1,$2,$3,$4)`, [gId, req.params.id, eventId, name]);
                created.push({ id: gId, name });
            }
            // For doubles/mixed doubles events, only assign teams (partner confirmed)
            const eventTypeRes = await client.query(`SELECT event_type FROM ${s}.tournament_events WHERE id=$1`, [eventId]);
            const eventType = eventTypeRes.rows[0]?.event_type ?? "";
            const isDoubles = eventType.includes("DOUBLES");
            // Auto-assign all confirmed registrations using snake-draft seeding by DUPR rating
            const regsRes = await client.query(`SELECT tr.id, tr.player_dupr_rating, u.dupr_rating AS user_dupr_rating
         FROM ${s}.tournament_registrations tr
         LEFT JOIN ${s}.users u ON tr.player_id = u.id
         WHERE tr.tournament_id=$1 AND tr.tournament_event_id=$2 AND tr.status='CONFIRMED'${isDoubles ? " AND tr.partner_id IS NOT NULL" : ""}`, [req.params.id, eventId]);
            if (regsRes.rows.length < groupCount * 3) {
                return res.status(400).json({ message: `Need at least ${groupCount * 3} confirmed players to create ${groupCount} groups (minimum 3 per group).` });
            }
            const allRegs = regsRes.rows.map((r) => ({
                id: r.id,
                rating: r.player_dupr_rating != null ? parseFloat(r.player_dupr_rating)
                    : r.user_dupr_rating != null ? parseFloat(r.user_dupr_rating)
                        : null
            }));
            const rated = allRegs
                .filter(r => r.rating !== null && r.rating > 0)
                .sort((a, b) => b.rating - a.rating);
            const unrated = allRegs.filter(r => r.rating === null || r.rating <= 0);
            // Snake-draft: seed 1→G1, 2→G2, …, n→Gn, n+1→Gn, n+2→Gn-1, …
            function snakeIdx(pos) {
                const round = Math.floor(pos / groupCount);
                const posInRound = pos % groupCount;
                return round % 2 === 0 ? posInRound : groupCount - 1 - posInRound;
            }
            // Single snake-draft pass over the combined list so even splits stay even
            const assignments = [];
            [...rated, ...unrated].forEach((r, i) => assignments.push({ regId: r.id, groupIdx: snakeIdx(i) }));
            for (const { regId, groupIdx } of assignments) {
                await client.query(`INSERT INTO ${s}.tournament_group_members (id, group_id, registration_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [`tgm_${nanoid(8)}`, created[groupIdx].id, regId]);
            }
            return res.json({ groups: created });
        }
        finally {
            client.release();
        }
    });
    app.patch("/tournaments/:id/groups/:groupId/members", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            registrationId: z.string(),
            action: z.enum(["add", "remove"])
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, registrationId, action } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            if (action === "add") {
                // For doubles events, reject solo registrations (no partner)
                const regCheck = await client.query(`SELECT tr.partner_id, te.event_type
           FROM ${s}.tournament_registrations tr
           JOIN ${s}.tournament_events te ON te.id = tr.tournament_event_id
           WHERE tr.id=$1`, [registrationId]);
                if (regCheck.rows.length > 0) {
                    const { partner_id, event_type } = regCheck.rows[0];
                    if (event_type?.includes("DOUBLES") && !partner_id) {
                        return res.status(400).json({ message: "Solo players cannot be assigned to groups in doubles divisions. A partner must be confirmed first." });
                    }
                }
                // Remove from any other group first (a player can only be in one group)
                const groupsRes = await client.query(`SELECT id FROM ${s}.tournament_groups WHERE tournament_id=$1`, [req.params.id]);
                const groupIds = groupsRes.rows.map((r) => r.id);
                if (groupIds.length > 0) {
                    await client.query(`DELETE FROM ${s}.tournament_group_members WHERE group_id = ANY($1) AND registration_id=$2`, [groupIds, registrationId]);
                }
                await client.query(`INSERT INTO ${s}.tournament_group_members (id, group_id, registration_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [`tgm_${nanoid(8)}`, req.params.groupId, registrationId]);
            }
            else {
                await client.query(`DELETE FROM ${s}.tournament_group_members WHERE group_id=$1 AND registration_id=$2`, [req.params.groupId, registrationId]);
            }
            return res.json({ ok: true });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournaments/:id/groups/:groupId/generate", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            courtCount: z.number().int().min(1).max(40).optional(),
            courtLabels: z.array(z.string()).optional(),
            scheduleDate: z.string().optional(),
            scheduleTime: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, courtCount, courtLabels, scheduleDate, scheduleTime } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Get group members (registration IDs)
            const membersRes = await client.query(`
        SELECT tr.player_id, tr.partner_id FROM ${s}.tournament_group_members gm
        JOIN ${s}.tournament_registrations tr ON tr.id = gm.registration_id
        WHERE gm.group_id=$1 AND tr.status='CONFIRMED'
        ORDER BY gm.created_at
      `, [req.params.groupId]);
            if (membersRes.rows.length < 2)
                return res.status(400).json({ message: "Need at least 2 confirmed players in the group." });
            const teams = membersRes.rows.map((r) => r.partner_id ? [r.player_id, r.partner_id] : [r.player_id]);
            // Clear existing group matches
            await client.query(`DELETE FROM ${s}.tournament_matches WHERE group_id=$1`, [req.params.groupId]);
            const rawMatches = generateRoundRobinMatches(teams);
            const groupRow = await client.query(`SELECT tournament_id, event_id FROM ${s}.tournament_groups WHERE id=$1`, [req.params.groupId]);
            const eventId = groupRow.rows[0]?.event_id ?? null;
            if (eventId) {
                await client.query(`UPDATE ${s}.tournament_events SET schedule_finalized=FALSE WHERE id=$1`, [eventId]);
            }
            const numCourts = courtCount && courtCount > 1 ? courtCount : (courtCount === 1 ? 1 : 0);
            const courts = numCourts > 0
                ? Array.from({ length: numCourts }, (_, i) => courtLabels?.[i]?.trim() || `Court ${i + 1}`)
                : (courtLabels && courtLabels.length > 0 ? courtLabels.map(c => c.trim()).filter(Boolean) : []);
            function addMinutes(date, time, mins) {
                const [h, m] = time.split(":").map(Number);
                const total = h * 60 + m + mins;
                const nh = Math.floor(total / 60) % 24;
                const nm = total % 60;
                return `${date} ${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}`;
            }
            const courtSlotCount = {};
            courts.forEach(c => { courtSlotCount[c] = 0; });
            const matchesToInsert = rawMatches.map((m, idx) => {
                let court = null;
                let scheduledAt = null;
                if (courts.length > 0) {
                    court = courts[idx % courts.length];
                    if (scheduleDate && scheduleTime) {
                        scheduledAt = addMinutes(scheduleDate, scheduleTime, courtSlotCount[court] * 30);
                    }
                    courtSlotCount[court]++;
                }
                else if (scheduleDate && scheduleTime) {
                    scheduledAt = addMinutes(scheduleDate, scheduleTime, idx * 30);
                }
                return { ...m, court, scheduledAt };
            });
            for (const m of matchesToInsert) {
                await client.query(`INSERT INTO ${s}.tournament_matches (id, tournament_id, tournament_event_id, group_id, round_number, match_number, bracket, court, scheduled_at, team1_ids, team2_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [`tm_${nanoid(8)}`, req.params.id, eventId, req.params.groupId, m.roundNumber, m.matchNumber, m.bracket, m.court, m.scheduledAt, m.team1Ids, m.team2Ids]);
            }
            return res.json({ matchCount: matchesToInsert.length });
        }
        finally {
            client.release();
        }
    });
    // ── Sub-divisions from group standings ───────────────────────────────────
    // ── Finalize RR for a division ────────────────────────────────────────────
    app.patch("/tournaments/:id/events/:eventId/finalize-rr", async (req, res) => {
        const body = z.object({ organizerId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "organizerId required." });
        const { organizerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            const evRes = await client.query(`SELECT id FROM ${s}.tournament_events WHERE id=$1 AND tournament_id=$2`, [req.params.eventId, req.params.id]);
            if (evRes.rows.length === 0)
                return res.status(404).json({ message: "Division not found." });
            await client.query(`UPDATE ${s}.tournament_events SET rr_finalized=TRUE WHERE id=$1`, [req.params.eventId]);
            return res.json({ message: "Round Robin finalized." });
        }
        finally {
            client.release();
        }
    });
    // ── Finalize Groups for a division (locks group assignments) ─────────────────
    app.patch("/tournaments/:id/events/:eventId/finalize-groups", async (req, res) => {
        const body = z.object({ organizerId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "organizerId required." });
        const { organizerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            const evRes = await client.query(`SELECT id FROM ${s}.tournament_events WHERE id=$1 AND tournament_id=$2`, [req.params.eventId, req.params.id]);
            if (evRes.rows.length === 0)
                return res.status(404).json({ message: "Division not found." });
            await client.query(`UPDATE ${s}.tournament_events SET groups_finalized=TRUE WHERE id=$1`, [req.params.eventId]);
            return res.json({ message: "Groups finalized." });
        }
        finally {
            client.release();
        }
    });
    // ── Finalize Schedule for a division (visible to participants) ───────────────
    app.patch("/tournaments/:id/events/:eventId/finalize-schedule", async (req, res) => {
        const body = z.object({ organizerId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "organizerId required." });
        const { organizerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            const evRes = await client.query(`SELECT id FROM ${s}.tournament_events WHERE id=$1 AND tournament_id=$2`, [req.params.eventId, req.params.id]);
            if (evRes.rows.length === 0)
                return res.status(404).json({ message: "Division not found." });
            await client.query(`UPDATE ${s}.tournament_events SET schedule_finalized=TRUE WHERE id=$1`, [req.params.eventId]);
            return res.json({ message: "Schedule finalized and visible to participants." });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournaments/:id/sub-divisions", async (req, res) => {
        const bodySchema = z.object({ organizerId: z.string(), eventId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, eventId } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Get all groups for this event with their members
            const groupsRes = await client.query(`
        SELECT g.id, COALESCE(ARRAY_AGG(gm.registration_id ORDER BY gm.created_at) FILTER (WHERE gm.registration_id IS NOT NULL), '{}') AS reg_ids
        FROM ${s}.tournament_groups g
        LEFT JOIN ${s}.tournament_group_members gm ON gm.group_id = g.id
        WHERE g.tournament_id=$1 AND g.event_id=$2
        GROUP BY g.id ORDER BY g.name
      `, [req.params.id, eventId]);
            const groups = groupsRes.rows;
            if (groups.length === 0)
                return res.status(400).json({ message: "No groups found for this division." });
            // Compute standings per group
            const groupStandingsArr = [];
            for (const group of groups) {
                const regIds = group.reg_ids ?? [];
                const matchesRes = await client.query(`
          SELECT team1_ids, team2_ids, score_team1, score_team2, winner_ids, status FROM ${s}.tournament_matches WHERE group_id=$1 AND status='CONFIRMED'
        `, [group.id]);
                const regsRes = await client.query(`SELECT id, player_id, partner_id FROM ${s}.tournament_registrations WHERE id = ANY($1)`, [regIds]);
                // Build sorted team key → regId map
                const teamToReg = new Map();
                for (const reg of regsRes.rows) {
                    const ids = [reg.player_id];
                    if (reg.partner_id)
                        ids.push(reg.partner_id);
                    teamToReg.set(ids.sort().join('|'), reg.id);
                }
                const stats = new Map();
                for (const id of regIds)
                    stats.set(id, { wins: 0, pf: 0, pa: 0 });
                for (const m of matchesRes.rows) {
                    const t1k = [...(m.team1_ids ?? [])].sort().join('|');
                    const t2k = [...(m.team2_ids ?? [])].sort().join('|');
                    const r1 = teamToReg.get(t1k);
                    const r2 = teamToReg.get(t2k);
                    if (!r1 || !r2)
                        continue;
                    const s1 = m.score_team1 ?? 0;
                    const s2 = m.score_team2 ?? 0;
                    if (s1 > s2)
                        stats.get(r1).wins++;
                    else if (s2 > s1)
                        stats.get(r2).wins++;
                    if (stats.has(r1)) {
                        stats.get(r1).pf += s1;
                        stats.get(r1).pa += s2;
                    }
                    if (stats.has(r2)) {
                        stats.get(r2).pf += s2;
                        stats.get(r2).pa += s1;
                    }
                }
                const sorted = regIds.filter(id => stats.has(id)).sort((a, b) => {
                    const sa = stats.get(a);
                    const sb = stats.get(b);
                    if (sb.wins !== sa.wins)
                        return sb.wins - sa.wins;
                    return (sb.pf - sb.pa) - (sa.pf - sa.pa);
                });
                groupStandingsArr.push(sorted.map(regId => ({ regId, wins: stats.get(regId).wins, pointDiff: stats.get(regId).pf - stats.get(regId).pa })));
            }
            // Collect tier members: position 0 = Grand Masters, 1 = Masters, 2 = Experts, 3 = Advanced
            const tiers = ['GRAND_MASTERS', 'MASTERS', 'EXPERTS', 'ADVANCED'];
            const tierMembers = [[], [], [], []];
            for (const groupStandings of groupStandingsArr) {
                for (let pos = 0; pos < groupStandings.length && pos < 4; pos++) {
                    tierMembers[pos].push(groupStandings[pos]);
                }
            }
            // Delete existing sub-divisions for this event
            const existingSDRes = await client.query(`SELECT id FROM ${s}.tournament_sub_divisions WHERE tournament_id=$1 AND event_id=$2`, [req.params.id, eventId]);
            for (const sd of existingSDRes.rows) {
                await client.query(`DELETE FROM ${s}.tournament_sub_division_members WHERE sub_division_id=$1`, [sd.id]);
                await client.query(`DELETE FROM ${s}.tournament_matches WHERE sub_division_id=$1`, [sd.id]);
            }
            await client.query(`DELETE FROM ${s}.tournament_sub_divisions WHERE tournament_id=$1 AND event_id=$2`, [req.params.id, eventId]);
            const created = [];
            for (let i = 0; i < tiers.length; i++) {
                if (tierMembers[i].length === 0)
                    continue;
                const sdId = `tsd_${nanoid(8)}`;
                await client.query(`INSERT INTO ${s}.tournament_sub_divisions (id, tournament_id, event_id, tier) VALUES ($1,$2,$3,$4)`, [sdId, req.params.id, eventId, tiers[i]]);
                const sorted = tierMembers[i].sort((a, b) => b.wins !== a.wins ? b.wins - a.wins : b.pointDiff - a.pointDiff);
                for (let j = 0; j < sorted.length; j++) {
                    await client.query(`INSERT INTO ${s}.tournament_sub_division_members (id, sub_division_id, registration_id, seed) VALUES ($1,$2,$3,$4)`, [`tsdm_${nanoid(8)}`, sdId, sorted[j].regId, j + 1]);
                }
                created.push({ id: sdId, tier: tiers[i], memberCount: sorted.length });
            }
            return res.json({ subDivisions: created });
        }
        finally {
            client.release();
        }
    });
    // ── Create Playoffs bracket from group standings ─────────────────────────
    app.post("/tournaments/:id/playoffs", async (req, res) => {
        const body = z.object({ organizerId: z.string(), eventId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, eventId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Get all groups for this event
            const groupsRes = await client.query(`
        SELECT g.id, g.name, COALESCE(ARRAY_AGG(gm.registration_id ORDER BY gm.created_at) FILTER (WHERE gm.registration_id IS NOT NULL), '{}') AS reg_ids
        FROM ${s}.tournament_groups g
        LEFT JOIN ${s}.tournament_group_members gm ON gm.group_id = g.id
        WHERE g.tournament_id=$1 AND g.event_id=$2
        GROUP BY g.id, g.name ORDER BY g.name
      `, [req.params.id, eventId]);
            const groups = groupsRes.rows;
            // Compute standings per group (same logic as sub-divisions)
            const groupStandingsArr = [];
            if (groups.length === 0) {
                // No groups — seed directly from confirmed registrations in this event
                const regsRes = await client.query(`SELECT id, player_id, partner_id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND tournament_event_id=$2 AND status='CONFIRMED'`, [req.params.id, eventId]);
                const seeds = regsRes.rows.map((r) => {
                    const ids = [r.player_id];
                    if (r.partner_id)
                        ids.push(r.partner_id);
                    return { regId: r.id, playerIds: ids, wins: 0, pointDiff: 0 };
                });
                groupStandingsArr.push(seeds);
            }
            for (const group of groups) {
                const regIds = group.reg_ids ?? [];
                const matchesRes = await client.query(`SELECT team1_ids, team2_ids, score_team1, score_team2, winner_ids, status FROM ${s}.tournament_matches WHERE group_id=$1 AND status='CONFIRMED'`, [group.id]);
                const regsRes = await client.query(`SELECT id, player_id, partner_id FROM ${s}.tournament_registrations WHERE id = ANY($1)`, [regIds]);
                const teamToReg = new Map();
                const regToPlayerIds = new Map();
                for (const reg of regsRes.rows) {
                    const ids = [reg.player_id];
                    if (reg.partner_id)
                        ids.push(reg.partner_id);
                    teamToReg.set(ids.sort().join('|'), reg.id);
                    regToPlayerIds.set(reg.id, ids);
                }
                const stats = new Map();
                for (const id of regIds)
                    stats.set(id, { wins: 0, pf: 0, pa: 0 });
                for (const m of matchesRes.rows) {
                    const t1k = [...(m.team1_ids ?? [])].sort().join('|');
                    const t2k = [...(m.team2_ids ?? [])].sort().join('|');
                    const r1 = teamToReg.get(t1k), r2 = teamToReg.get(t2k);
                    if (!r1 || !r2)
                        continue;
                    const s1 = m.score_team1 ?? 0, s2 = m.score_team2 ?? 0;
                    if (s1 > s2)
                        stats.get(r1).wins++;
                    else if (s2 > s1)
                        stats.get(r2).wins++;
                    if (stats.has(r1)) {
                        stats.get(r1).pf += s1;
                        stats.get(r1).pa += s2;
                    }
                    if (stats.has(r2)) {
                        stats.get(r2).pf += s2;
                        stats.get(r2).pa += s1;
                    }
                }
                const sorted = regIds.filter(id => stats.has(id)).sort((a, b) => {
                    const sa = stats.get(a), sb = stats.get(b);
                    if (sb.wins !== sa.wins)
                        return sb.wins - sa.wins;
                    return (sb.pf - sb.pa) - (sa.pf - sa.pa);
                });
                groupStandingsArr.push(sorted.map(regId => ({ regId, playerIds: regToPlayerIds.get(regId) ?? [], wins: stats.get(regId).wins, pointDiff: stats.get(regId).pf - stats.get(regId).pa })));
            }
            // Determine bracket size: try QF (8 teams) first, fall back to SF (4 teams).
            // advancersPerGroup must be a whole number and every group must supply that many.
            let advancersPerGroup = 0;
            let bracketLabel = "";
            const effectiveGroupCount = groupStandingsArr.length || 1;
            for (const [target, label] of [[8, "Quarterfinal"], [4, "Semifinal"], [2, "Final"]]) {
                const adv = target / effectiveGroupCount;
                if (!Number.isInteger(adv))
                    continue;
                if (groupStandingsArr.every(gs => gs.length >= adv)) {
                    advancersPerGroup = adv;
                    bracketLabel = label;
                    break;
                }
            }
            if (advancersPerGroup === 0) {
                return res.status(400).json({ message: `Not enough players per group to create a playoff bracket. Need at least 1 per group to create a Final.` });
            }
            // Sort groups by their top player's overall standing so the strongest group
            // gets index 0. Then interleave seeds position-by-position (all group-0 1st-places,
            // then group-1 1st-places, etc.) so that complementary seed pairs (1&8, 2&7, 3&6,
            // 4&5) always come from different groups — guaranteeing cross-group QF matchups.
            const sortedGroupStandings = [...groupStandingsArr].sort((ga, gb) => {
                const a = ga[0], b = gb[0];
                if (!a && !b)
                    return 0;
                if (!a)
                    return 1;
                if (!b)
                    return -1;
                return b.wins !== a.wins ? b.wins - a.wins : b.pointDiff - a.pointDiff;
            });
            const seeds = [];
            for (let pos = 0; pos < advancersPerGroup; pos++) {
                for (const gs of sortedGroupStandings) {
                    if (gs.length > pos)
                        seeds.push(gs[pos].playerIds);
                }
            }
            void bracketLabel; // used in response below
            // Remove existing playoff matches for this event
            await client.query(`DELETE FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF'`, [req.params.id, eventId]);
            const playoffMatches = generatePlayoffBracket(seeds);
            for (const m of playoffMatches) {
                await client.query(`INSERT INTO ${s}.tournament_matches (id, tournament_id, tournament_event_id, round_number, match_number, bracket, team1_ids, team2_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [`tm_${nanoid(8)}`, req.params.id, eventId, m.roundNumber, m.matchNumber, m.bracket, m.team1Ids, m.team2Ids]);
            }
            return res.json({ message: `${bracketLabel} bracket created with ${playoffMatches.length} matches.`, count: playoffMatches.length, bracketType: bracketLabel });
        }
        finally {
            client.release();
        }
    });
    // ── Create 3rd place match from SF losers ────────────────────────────────
    app.post("/tournaments/:id/playoffs/third-place", async (req, res) => {
        const body = z.object({ organizerId: z.string(), eventId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, eventId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Find the Final round number (max round of PLAYOFF bracket)
            const maxRoundRes = await client.query(`SELECT MAX(round_number) AS max_round FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF'`, [req.params.id, eventId]);
            const finalRound = maxRoundRes.rows[0]?.max_round ?? 0;
            const sfRound = finalRound - 1;
            if (sfRound < 1)
                return res.status(400).json({ message: "No semi-final round found." });
            const sfRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF' AND round_number=$3 AND status='CONFIRMED' ORDER BY match_number`, [req.params.id, eventId, sfRound]);
            if (sfRes.rows.length < 2)
                return res.status(400).json({ message: "Both semi-final matches must be confirmed first." });
            const losers = sfRes.rows.map((m) => {
                const t1 = m.team1_ids ?? [], t2 = m.team2_ids ?? [], w = m.winner_ids ?? [];
                return w.some(id => t1.includes(id)) ? t2 : t1;
            });
            await client.query(`DELETE FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF_3RD'`, [req.params.id, eventId]);
            await client.query(`INSERT INTO ${s}.tournament_matches (id, tournament_id, tournament_event_id, round_number, match_number, bracket, team1_ids, team2_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [`tm_${nanoid(8)}`, req.params.id, eventId, finalRound, 999, 'PLAYOFF_3RD', losers[0], losers[1]]);
            return res.json({ message: "3rd place match created." });
        }
        finally {
            client.release();
        }
    });
    // ── Declare division winners from playoff results ─────────────────────────
    app.post("/tournaments/:id/events/:eventId/declare-winners", async (req, res) => {
        const body = z.object({ organizerId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "organizerId required." });
        const { organizerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Find Final match (max round, bracket=PLAYOFF, status=CONFIRMED)
            const finalRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF' ORDER BY round_number DESC, match_number LIMIT 1`, [req.params.id, req.params.eventId]);
            if (!finalRes.rows.length)
                return res.status(400).json({ message: "No playoff final found." });
            const finalMatch = finalRes.rows[0];
            if (finalMatch.status !== 'CONFIRMED')
                return res.status(400).json({ message: "Final match must be confirmed first." });
            const winner = finalMatch.winner_ids ?? [];
            const t1 = finalMatch.team1_ids ?? [], t2 = finalMatch.team2_ids ?? [];
            const runnerUp = winner.some(id => t1.includes(id)) ? t2 : t1;
            // Delete existing placements for this event
            await client.query(`DELETE FROM ${s}.tournament_placements WHERE tournament_id=$1 AND event_id=$2`, [req.params.id, req.params.eventId]);
            // 1st place
            await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, event_id, position, player_ids, label) VALUES ($1,$2,$3,$4,$5,$6)`, [`tp_${nanoid(8)}`, req.params.id, req.params.eventId, 1, winner, '🥇 Champion']);
            // 2nd place
            await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, event_id, position, player_ids, label) VALUES ($1,$2,$3,$4,$5,$6)`, [`tp_${nanoid(8)}`, req.params.id, req.params.eventId, 2, runnerUp, '🥈 Runner-Up']);
            // 3rd place (if match exists and confirmed)
            const thirdRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF_3RD' AND status='CONFIRMED'`, [req.params.id, req.params.eventId]);
            if (thirdRes.rows.length > 0) {
                const tm = thirdRes.rows[0];
                const tw = tm.winner_ids ?? [];
                await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, event_id, position, player_ids, label) VALUES ($1,$2,$3,$4,$5,$6)`, [`tp_${nanoid(8)}`, req.params.id, req.params.eventId, 3, tw, '🥉 3rd Place']);
            }
            return res.json({ message: "Winners declared." });
        }
        finally {
            client.release();
        }
    });
    // ── Declare winners for a sub-division bracket ───────────────────────────
    app.post("/tournaments/:id/sub-divisions/:subDivId/declare-winners", async (req, res) => {
        const body = z.object({ organizerId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "organizerId required." });
        const { organizerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Find the Final (highest-round BRACKET match for this sub-division)
            const finalRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE sub_division_id=$1 AND bracket='BRACKET' ORDER BY round_number DESC, match_number LIMIT 1`, [req.params.subDivId]);
            if (!finalRes.rows.length)
                return res.status(400).json({ message: "No bracket final found." });
            const finalMatch = finalRes.rows[0];
            if (finalMatch.status !== 'CONFIRMED')
                return res.status(400).json({ message: "Final match must be confirmed first." });
            const eventId = finalMatch.tournament_event_id;
            const winner = finalMatch.winner_ids ?? [];
            const t1 = finalMatch.team1_ids ?? [], t2 = finalMatch.team2_ids ?? [];
            const runnerUp = winner.some((id) => t1.includes(id)) ? t2 : t1;
            // Replace existing placements for this sub-division
            await client.query(`DELETE FROM ${s}.tournament_placements WHERE tournament_id=$1 AND sub_division_id=$2`, [req.params.id, req.params.subDivId]);
            await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, event_id, sub_division_id, position, player_ids, label) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [`tp_${nanoid(8)}`, req.params.id, eventId, req.params.subDivId, 1, winner, '🥇 Champion']);
            await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, event_id, sub_division_id, position, player_ids, label) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [`tp_${nanoid(8)}`, req.params.id, eventId, req.params.subDivId, 2, runnerUp, '🥈 Runner-Up']);
            const thirdRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE sub_division_id=$1 AND bracket='BRACKET_3RD' AND status='CONFIRMED'`, [req.params.subDivId]);
            if (thirdRes.rows.length > 0) {
                const tm = thirdRes.rows[0];
                await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, event_id, sub_division_id, position, player_ids, label) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [`tp_${nanoid(8)}`, req.params.id, eventId, req.params.subDivId, 3, tm.winner_ids ?? [], '🥉 3rd Place']);
            }
            return res.json({ message: "Winners declared." });
        }
        finally {
            client.release();
        }
    });
    // ── Generate seeded bracket for a sub-division ───────────────────────────
    app.post("/tournaments/:id/sub-divisions/:subDivId/generate-bracket", async (req, res) => {
        const bodySchema = z.object({ organizerId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            const sdRes = await client.query(`SELECT sd.*, sdm.registration_id, sdm.seed, tr.player_id, tr.partner_id, tr.tournament_event_id FROM ${s}.tournament_sub_divisions sd JOIN ${s}.tournament_sub_division_members sdm ON sdm.sub_division_id = sd.id JOIN ${s}.tournament_registrations tr ON tr.id = sdm.registration_id WHERE sd.id=$1 ORDER BY sdm.seed`, [req.params.subDivId]);
            if (!sdRes.rows.length)
                return res.status(404).json({ message: "Sub-division not found." });
            const sd = sdRes.rows[0];
            const teams = sdRes.rows.map((r) => r.partner_id ? [r.player_id, r.partner_id] : [r.player_id]);
            const eventId = sd.tournament_event_id ?? null;
            // Clear existing sub-division matches
            await client.query(`DELETE FROM ${s}.tournament_matches WHERE sub_division_id=$1`, [req.params.subDivId]);
            const matchesToInsert = generateSeededBracketMatches(teams);
            for (const m of matchesToInsert) {
                await client.query(`INSERT INTO ${s}.tournament_matches (id, tournament_id, tournament_event_id, sub_division_id, round_number, match_number, bracket, team1_ids, team2_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [`tm_${nanoid(8)}`, req.params.id, eventId, req.params.subDivId, m.roundNumber, m.matchNumber, m.bracket, m.team1Ids, m.team2Ids]);
            }
            return res.json({ matchCount: matchesToInsert.length });
        }
        finally {
            client.release();
        }
    });
    // ── Create 3rd place match for a sub-division bracket ────────────────────
    app.post("/tournaments/:id/sub-divisions/:subDivId/third-place", async (req, res) => {
        const body = z.object({ organizerId: z.string() }).safeParse(req.body);
        if (!body.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId } = body.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (!tRes.rows.length)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Organizer only." });
            // Find the SF matches (round before the Final = max round among BRACKET matches)
            const maxRoundRes = await client.query(`SELECT MAX(round_number) AS max_round FROM ${s}.tournament_matches WHERE sub_division_id=$1 AND bracket='BRACKET'`, [req.params.subDivId]);
            const maxRound = maxRoundRes.rows[0]?.max_round ?? 0;
            if (maxRound < 2)
                return res.status(400).json({ message: "Not enough rounds for a 3rd place match." });
            const sfRound = maxRound - 1;
            const sfRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE sub_division_id=$1 AND bracket='BRACKET' AND round_number=$2 ORDER BY match_number`, [req.params.subDivId, sfRound]);
            if (sfRes.rows.length < 2)
                return res.status(400).json({ message: "Need 2 semi-final matches." });
            const bothConfirmed = sfRes.rows.every((m) => m.winner_ids && m.winner_ids.length > 0);
            // Delete any existing 3rd place match for this sub-division
            await client.query(`DELETE FROM ${s}.tournament_matches WHERE sub_division_id=$1 AND bracket='BRACKET_3RD'`, [req.params.subDivId]);
            const t1Ids = [];
            const t2Ids = [];
            if (bothConfirmed) {
                const sf1 = sfRes.rows[0], sf2 = sfRes.rows[1];
                const loser1 = sf1.winner_ids.includes(sf1.team1_ids[0]) ? sf1.team2_ids : sf1.team1_ids;
                const loser2 = sf2.winner_ids.includes(sf2.team1_ids[0]) ? sf2.team2_ids : sf2.team1_ids;
                t1Ids.push(...loser1);
                t2Ids.push(...loser2);
            }
            const newId = `tm_${nanoid(8)}`;
            const sdInfoRes = await client.query(`SELECT tournament_event_id FROM ${s}.tournament_matches WHERE sub_division_id=$1 LIMIT 1`, [req.params.subDivId]);
            const eventId = sdInfoRes.rows[0]?.tournament_event_id ?? null;
            await client.query(`INSERT INTO ${s}.tournament_matches (id, tournament_id, tournament_event_id, sub_division_id, round_number, match_number, bracket, team1_ids, team2_ids, status)
         VALUES ($1,$2,$3,$4,$5,$6,'BRACKET_3RD',$7,$8,$9)`, [newId, req.params.id, eventId, req.params.subDivId, maxRound, 999,
                t1Ids.length > 0 ? t1Ids : [], t2Ids.length > 0 ? t2Ids : [],
                t1Ids.length > 0 ? 'SCHEDULED' : 'PENDING']);
            return res.json({ message: "3rd place match created." });
        }
        finally {
            client.release();
        }
    });
    // ── Tournament partner invites ──────────────────────────────────────────────
    app.get("/tournament-partner-invites/:userId", async (req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`
        SELECT tpi.*,
          t.name       AS tournament_name,
          t.event_type AS event_type,
          t.start_date AS start_date,
          u.name       AS inviter_name
        FROM ${s}.tournament_partner_invites tpi
        JOIN ${s}.tournaments t ON t.id = tpi.tournament_id
        JOIN ${s}.users       u ON u.id = tpi.inviter_id
        WHERE tpi.invitee_id=$1 AND tpi.status='PENDING'
        ORDER BY tpi.created_at DESC`, [req.params.userId]);
            return res.json({
                invites: result.rows.map((r) => ({
                    id: r.id,
                    tournamentId: r.tournament_id,
                    tournamentName: r.tournament_name,
                    eventType: r.event_type,
                    startDate: r.start_date ?? undefined,
                    inviterId: r.inviter_id,
                    inviterName: r.inviter_name,
                    registrationId: r.registration_id,
                    createdAt: r.created_at
                }))
            });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournament-partner-invites/:inviteId/accept", async (req, res) => {
        const bodySchema = z.object({ userId: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const invRes = await client.query(`SELECT * FROM ${s}.tournament_partner_invites WHERE id=$1`, [req.params.inviteId]);
            if (invRes.rows.length === 0)
                return res.status(404).json({ message: "Invite not found." });
            const inv = invRes.rows[0];
            if (inv.status !== "PENDING")
                return res.status(400).json({ message: "Invite is no longer pending." });
            const existingReg = await client.query(`SELECT id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND player_id=$2`, [inv.tournament_id, parsed.data.userId]);
            if (existingReg.rows.length === 0) {
                const regId = `tr_${nanoid(8)}`;
                await client.query(`INSERT INTO ${s}.tournament_registrations (id, tournament_id, player_id, partner_id, status) VALUES ($1,$2,$3,$4,'CONFIRMED')`, [regId, inv.tournament_id, parsed.data.userId, inv.inviter_id]);
            }
            else {
                await client.query(`UPDATE ${s}.tournament_registrations SET partner_id=$1, status='CONFIRMED' WHERE id=$2`, [inv.inviter_id, existingReg.rows[0].id]);
            }
            await Promise.all([
                client.query(`UPDATE ${s}.tournament_registrations SET status='CONFIRMED' WHERE id=$1`, [inv.registration_id]),
                client.query(`UPDATE ${s}.tournament_partner_invites SET status='ACCEPTED' WHERE id=$1`, [req.params.inviteId]),
                client.query(`UPDATE ${s}.tournaments SET participant_ids = array_append(participant_ids, $1) WHERE id=$2 AND NOT ($1 = ANY(participant_ids))`, [parsed.data.userId, inv.tournament_id])
            ]);
            return res.json({ message: "Partner invite accepted." });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournament-partner-invites/:inviteId/decline", async (req, res) => {
        const client = await pool.connect();
        try {
            const invRes = await client.query(`SELECT id FROM ${s}.tournament_partner_invites WHERE id=$1`, [req.params.inviteId]);
            if (invRes.rows.length === 0)
                return res.status(404).json({ message: "Invite not found." });
            await client.query(`UPDATE ${s}.tournament_partner_invites SET status='DECLINED' WHERE id=$1`, [req.params.inviteId]);
            return res.json({ message: "Partner invite declined." });
        }
        finally {
            client.release();
        }
    });
    // ── Schedule generation ───────────────────────────────────────────────────
    app.post("/tournaments/:id/generate-schedule", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            tournamentEventId: z.string().optional(),
            courtCount: z.number().int().min(1).max(40).optional(),
            courtLabels: z.array(z.string()).optional(),
            scheduleDate: z.string().optional(),
            scheduleTime: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, tournamentEventId, courtCount, courtLabels, scheduleDate, scheduleTime } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT * FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            const tournament = rowToTournament(tRes.rows[0]);
            if (tournament.createdBy !== organizerId) {
                return res.status(403).json({ message: "Only the organizer can generate the schedule." });
            }
            // Filter registrations to a specific division if provided
            const regsRes = tournamentEventId
                ? await client.query(`SELECT player_id, partner_id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND tournament_event_id=$2 AND status='CONFIRMED'`, [req.params.id, tournamentEventId])
                : await client.query(`SELECT player_id, partner_id FROM ${s}.tournament_registrations WHERE tournament_id=$1 AND status='CONFIRMED'`, [req.params.id]);
            if (regsRes.rows.length < 2) {
                return res.status(400).json({ message: "Need at least 2 confirmed registrations for this division." });
            }
            const seen = new Set();
            const teams = [];
            for (const row of regsRes.rows) {
                if (seen.has(row.player_id))
                    continue;
                seen.add(row.player_id);
                if (row.partner_id)
                    seen.add(row.partner_id);
                teams.push(row.partner_id ? [row.player_id, row.partner_id] : [row.player_id]);
            }
            // Clear only this division's existing matches (or all if no division)
            if (tournamentEventId) {
                await client.query(`DELETE FROM ${s}.tournament_matches WHERE tournament_id=$1 AND tournament_event_id=$2`, [req.params.id, tournamentEventId]);
                await client.query(`UPDATE ${s}.tournament_events SET schedule_finalized=FALSE WHERE id=$1`, [tournamentEventId]);
            }
            else {
                await client.query(`DELETE FROM ${s}.tournament_matches WHERE tournament_id=$1`, [req.params.id]);
                await client.query(`UPDATE ${s}.tournament_events SET schedule_finalized=FALSE WHERE tournament_id=$1`, [req.params.id]);
            }
            const rawMatches = tournament.format === "DOUBLE_ELIMINATION"
                ? generateSingleEliminationBracket(teams)
                : generateRoundRobinMatches(teams);
            // Build court list
            const numCourts = courtCount && courtCount > 1 ? courtCount : (courtCount === 1 ? 1 : 0);
            const courts = numCourts > 0
                ? Array.from({ length: numCourts }, (_, i) => courtLabels?.[i]?.trim() || `Court ${i + 1}`)
                : (courtLabels && courtLabels.length > 0 ? courtLabels.map(c => c.trim()).filter(Boolean) : []);
            function addMinutesToTime(date, time, mins) {
                const [h, m] = time.split(":").map(Number);
                const total = h * 60 + m + mins;
                const nh = Math.floor(total / 60) % 24;
                const nm = total % 60;
                return `${date} ${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}`;
            }
            const courtSlotCount = {};
            courts.forEach(c => { courtSlotCount[c] = 0; });
            const matchesToInsert = rawMatches.map((m, idx) => {
                let court = null;
                let scheduledAt = null;
                if (courts.length > 0) {
                    court = courts[idx % courts.length];
                    if (scheduleDate && scheduleTime) {
                        scheduledAt = addMinutesToTime(scheduleDate, scheduleTime, courtSlotCount[court] * 30);
                    }
                    courtSlotCount[court]++;
                }
                else if (scheduleDate && scheduleTime) {
                    scheduledAt = addMinutesToTime(scheduleDate, scheduleTime, idx * 30);
                }
                return { ...m, court, scheduledAt };
            });
            for (const m of matchesToInsert) {
                const id = `tm_${nanoid(8)}`;
                await client.query(`INSERT INTO ${s}.tournament_matches (id, tournament_id, tournament_event_id, round_number, match_number, bracket, court, scheduled_at, team1_ids, team2_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, req.params.id, tournamentEventId ?? null, m.roundNumber, m.matchNumber, m.bracket, m.court, m.scheduledAt, m.team1Ids, m.team2Ids]);
            }
            await client.query(`UPDATE ${s}.tournaments SET status='ACTIVE' WHERE id=$1 AND status='PLANNED'`, [req.params.id]);
            return res.json({ message: `Generated ${matchesToInsert.length} matches.`, count: matchesToInsert.length });
        }
        finally {
            client.release();
        }
    });
    // ── Match score flow ──────────────────────────────────────────────────────
    app.post("/tournament-matches/:matchId/report", async (req, res) => {
        const bodySchema = z.object({
            reportedBy: z.string(),
            scoreTeam1: z.number().optional(),
            scoreTeam2: z.number().optional(),
            scoreRaw: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid score payload." });
        const client = await pool.connect();
        try {
            const mRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE id=$1`, [req.params.matchId]);
            if (mRes.rows.length === 0)
                return res.status(404).json({ message: "Match not found." });
            if (mRes.rows[0].status === "CONFIRMED") {
                return res.status(400).json({ message: "Score already confirmed by organizer." });
            }
            const { reportedBy, scoreTeam1, scoreTeam2, scoreRaw } = parsed.data;
            await client.query(`UPDATE ${s}.tournament_matches SET score_team1=$1, score_team2=$2, score_raw=$3, status='PENDING_APPROVAL', reported_by=$4 WHERE id=$5`, [scoreTeam1 ?? null, scoreTeam2 ?? null, scoreRaw ?? null, reportedBy, req.params.matchId]);
            return res.json({ message: "Score reported, awaiting organizer confirmation." });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournament-matches/:matchId/confirm", async (req, res) => {
        const bodySchema = z.object({ confirmedBy: z.string() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const mRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE id=$1`, [req.params.matchId]);
            if (mRes.rows.length === 0)
                return res.status(404).json({ message: "Match not found." });
            const match = mRes.rows[0];
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [match.tournament_id]);
            if (tRes.rows[0]?.created_by !== parsed.data.confirmedBy) {
                return res.status(403).json({ message: "Only the organizer can confirm scores." });
            }
            let winnerIds = null;
            if (match.score_team1 !== null && match.score_team2 !== null) {
                winnerIds = match.score_team1 >= match.score_team2 ? match.team1_ids : match.team2_ids;
            }
            await client.query(`UPDATE ${s}.tournament_matches SET status='CONFIRMED', confirmed_by=$1, confirmed_at=now(), winner_ids=$2 WHERE id=$3`, [parsed.data.confirmedBy, winnerIds, req.params.matchId]);
            // Auto-advance PLAYOFF bracket when a full round completes
            if (match.bracket === 'PLAYOFF' && winnerIds && match.tournament_event_id) {
                const roundRes = await client.query(`SELECT id, match_number, winner_ids, team1_ids, team2_ids FROM ${s}.tournament_matches
           WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF' AND round_number=$3
           ORDER BY match_number`, [match.tournament_id, match.tournament_event_id, match.round_number]);
                const allDone = roundRes.rows.every((m) => m.winner_ids && m.winner_ids.length > 0);
                if (allDone) {
                    const nextRoundRes = await client.query(`SELECT id, match_number FROM ${s}.tournament_matches
             WHERE tournament_id=$1 AND tournament_event_id=$2 AND bracket='PLAYOFF' AND round_number=$3
             ORDER BY match_number`, [match.tournament_id, match.tournament_event_id, match.round_number + 1]);
                    const winners = roundRes.rows.map((m) => m.winner_ids);
                    for (let i = 0; i < nextRoundRes.rows.length; i++) {
                        await client.query(`UPDATE ${s}.tournament_matches SET team1_ids=$1, team2_ids=$2, status='SCHEDULED' WHERE id=$3`, [winners[i * 2] ?? [], winners[i * 2 + 1] ?? [], nextRoundRes.rows[i].id]);
                    }
                }
            }
            // Auto-advance sub-division BRACKET when a full round completes
            if (match.bracket === 'BRACKET' && winnerIds && match.sub_division_id) {
                const roundRes = await client.query(`SELECT id, match_number, winner_ids, team1_ids, team2_ids FROM ${s}.tournament_matches
           WHERE sub_division_id=$1 AND bracket='BRACKET' AND round_number=$2
           ORDER BY match_number`, [match.sub_division_id, match.round_number]);
                const allDone = roundRes.rows.every((m) => m.winner_ids && m.winner_ids.length > 0);
                if (allDone) {
                    // Populate next-round main bracket matches with winners
                    const nextRoundRes = await client.query(`SELECT id, match_number FROM ${s}.tournament_matches
             WHERE sub_division_id=$1 AND bracket='BRACKET' AND round_number=$2
             ORDER BY match_number`, [match.sub_division_id, match.round_number + 1]);
                    const winners = roundRes.rows.map((m) => m.winner_ids);
                    for (let i = 0; i < nextRoundRes.rows.length; i++) {
                        await client.query(`UPDATE ${s}.tournament_matches SET team1_ids=$1, team2_ids=$2, status='SCHEDULED' WHERE id=$3`, [winners[i * 2] ?? [], winners[i * 2 + 1] ?? [], nextRoundRes.rows[i].id]);
                    }
                    // If this was the SF round (exactly 2 matches, next round has 1 match = Final),
                    // populate the 3rd place match with the losers if it exists.
                    if (roundRes.rows.length === 2 && nextRoundRes.rows.length === 1) {
                        const thirdRes = await client.query(`SELECT id FROM ${s}.tournament_matches WHERE sub_division_id=$1 AND bracket='BRACKET_3RD'`, [match.sub_division_id]);
                        if (thirdRes.rows.length > 0) {
                            const losers = roundRes.rows.map(m => {
                                const w = m.winner_ids ?? [];
                                const t1 = m.team1_ids ?? [];
                                return w.includes(t1[0]) ? (m.team2_ids ?? []) : t1;
                            });
                            await client.query(`UPDATE ${s}.tournament_matches SET team1_ids=$1, team2_ids=$2, status='SCHEDULED' WHERE id=$3`, [losers[0] ?? [], losers[1] ?? [], thirdRes.rows[0].id]);
                        }
                    }
                }
            }
            return res.json({ message: "Score confirmed." });
        }
        finally {
            client.release();
        }
    });
    app.patch("/tournament-matches/:matchId", async (req, res) => {
        const bodySchema = z.object({
            editedBy: z.string(),
            scoreTeam1: z.number().optional(),
            scoreTeam2: z.number().optional(),
            scoreRaw: z.string().optional(),
            court: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const mRes = await client.query(`SELECT * FROM ${s}.tournament_matches WHERE id=$1`, [req.params.matchId]);
            if (mRes.rows.length === 0)
                return res.status(404).json({ message: "Match not found." });
            const match = mRes.rows[0];
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [match.tournament_id]);
            if (tRes.rows[0]?.created_by !== parsed.data.editedBy) {
                return res.status(403).json({ message: "Only the organizer can edit scores." });
            }
            const { scoreTeam1, scoreTeam2, scoreRaw, court } = parsed.data;
            const s1 = scoreTeam1 !== undefined ? scoreTeam1 : match.score_team1;
            const s2 = scoreTeam2 !== undefined ? scoreTeam2 : match.score_team2;
            const winnerIds = s1 !== null && s2 !== null ? (s1 >= s2 ? match.team1_ids : match.team2_ids) : match.winner_ids;
            await client.query(`UPDATE ${s}.tournament_matches SET
           score_team1 = COALESCE($1, score_team1),
           score_team2 = COALESCE($2, score_team2),
           score_raw   = COALESCE($3, score_raw),
           court       = COALESCE($4, court),
           winner_ids  = $5,
           status      = 'CONFIRMED',
           confirmed_by = $6,
           confirmed_at = now()
         WHERE id=$7`, [scoreTeam1 ?? null, scoreTeam2 ?? null, scoreRaw ?? null, court ?? null, winnerIds, parsed.data.editedBy, req.params.matchId]);
            return res.json({ message: "Match updated." });
        }
        finally {
            client.release();
        }
    });
    app.patch("/tournaments/:id/status", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            status: z.enum(["PLANNED", "ACTIVE", "COMPLETED"])
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by, status FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== parsed.data.organizerId) {
                return res.status(403).json({ message: "Only the organizer can change tournament status." });
            }
            if (["CANCELLED", "CLOSED"].includes(tRes.rows[0].status)) {
                return res.status(409).json({ message: "Cannot change status of a cancelled or closed tournament." });
            }
            await client.query(`UPDATE ${s}.tournaments SET status=$1 WHERE id=$2`, [parsed.data.status, req.params.id]);
            return res.json({ message: `Status updated to ${parsed.data.status}.` });
        }
        finally {
            client.release();
        }
    });
    // ── Organizer update tournament details ───────────────────────────────────
    app.patch("/tournaments/:id/details", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            name: z.string().min(2).optional(),
            location: z.string().optional().nullable(),
            startDate: z.string().optional().nullable(),
            endDate: z.string().optional().nullable(),
            registrationStartDate: z.string().optional().nullable(),
            registrationEndDate: z.string().optional().nullable(),
            withdrawDeadline: z.string().optional().nullable(),
            description: z.string().optional().nullable(),
            maxTeams: z.number().optional().nullable(),
            isDuprReported: z.boolean().optional(),
            registrationClosed: z.boolean().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const { organizerId, ...fields } = parsed.data;
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Only the organizer can update tournament details." });
            const colMap = {
                name: "name", location: "location", startDate: "start_date", endDate: "end_date",
                registrationStartDate: "registration_start_date", registrationEndDate: "registration_end_date",
                withdrawDeadline: "withdraw_deadline", description: "description", maxTeams: "max_teams",
                isDuprReported: "is_dupr_reported", registrationClosed: "registration_closed"
            };
            const sets = [];
            const vals = [];
            for (const [k, col] of Object.entries(colMap)) {
                if (k in fields && fields[k] !== undefined) {
                    sets.push(`${col}=$${vals.length + 1}`);
                    vals.push(fields[k]);
                }
            }
            if (sets.length === 0)
                return res.status(400).json({ message: "Nothing to update." });
            vals.push(req.params.id);
            const result = await client.query(`UPDATE ${s}.tournaments SET ${sets.join(",")} WHERE id=$${vals.length} RETURNING *`, vals);
            return res.json({ tournament: rowToTournament(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournaments/:id/cancel", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            reason: z.string().min(1)
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "A cancellation reason is required." });
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by, status FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== parsed.data.organizerId) {
                return res.status(403).json({ message: "Only the organizer can cancel this tournament." });
            }
            if (tRes.rows[0].status === "CANCELLED") {
                return res.status(409).json({ message: "Tournament is already cancelled." });
            }
            if (tRes.rows[0].status === "CLOSED") {
                return res.status(409).json({ message: "A closed tournament cannot be cancelled." });
            }
            await client.query(`UPDATE ${s}.tournaments SET status='CANCELLED', cancelled_reason=$1, cancelled_at=now() WHERE id=$2`, [parsed.data.reason, req.params.id]);
            return res.json({ message: "Tournament cancelled." });
        }
        finally {
            client.release();
        }
    });
    app.post("/tournaments/:id/close", async (req, res) => {
        const placementSchema = z.object({
            position: z.number().int().min(1),
            playerIds: z.array(z.string()).min(1),
            label: z.string().optional(),
            note: z.string().optional()
        });
        const bodySchema = z.object({
            organizerId: z.string(),
            placements: z.array(placementSchema).min(1)
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid close payload. Provide at least one placement." });
        const client = await pool.connect();
        try {
            const tRes = await client.query(`SELECT created_by, status FROM ${s}.tournaments WHERE id=$1`, [req.params.id]);
            if (tRes.rows.length === 0)
                return res.status(404).json({ message: "Tournament not found." });
            if (tRes.rows[0].created_by !== parsed.data.organizerId) {
                return res.status(403).json({ message: "Only the organizer can close this tournament." });
            }
            if (tRes.rows[0].status === "CANCELLED") {
                return res.status(409).json({ message: "A cancelled tournament cannot be closed." });
            }
            if (tRes.rows[0].status === "CLOSED") {
                return res.status(409).json({ message: "Tournament is already closed." });
            }
            // Upsert placements
            for (const p of parsed.data.placements) {
                const pid = `tp_${nanoid(8)}`;
                await client.query(`INSERT INTO ${s}.tournament_placements (id, tournament_id, position, player_ids, label, note)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (tournament_id, position) DO UPDATE SET player_ids=$4, label=$5, note=$6`, [pid, req.params.id, p.position, p.playerIds, p.label ?? null, p.note ?? null]);
            }
            await client.query(`UPDATE ${s}.tournaments SET status='CLOSED' WHERE id=$1`, [req.params.id]);
            return res.json({ message: "Tournament closed and winners declared." });
        }
        finally {
            client.release();
        }
    });
    // ── Leagues ───────────────────────────────────────────────────────────────
    app.post("/leagues", async (req, res) => {
        const bodySchema = z.object({
            createdBy: z.string(),
            name: z.string().min(2),
            clubId: z.string().optional(),
            format: z.enum(["FIXED_PARTNER", "ROTATIONAL"]).optional().default("ROTATIONAL"),
            durationWeeks: z.number().int().min(1).max(52).optional().default(8),
            dropWeeks: z.number().int().min(0).max(10).optional().default(1),
            playersPerCourt: z.number().int().min(2).max(8).optional().default(4),
            skillLevel: z.string().optional(),
            location: z.string().optional(),
            description: z.string().optional(),
            startDate: z.string().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid league payload." });
        const { createdBy, name, clubId, format, durationWeeks, dropWeeks, playersPerCourt, skillLevel, location, description, startDate } = parsed.data;
        const client = await pool.connect();
        try {
            const id = `lg_${nanoid(8)}`;
            const result = await client.query(`INSERT INTO ${s}.leagues (id, name, club_id, format, duration_weeks, drop_weeks, players_per_court, skill_level, location, description, start_date, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [id, name, clubId ?? null, format, durationWeeks, dropWeeks, playersPerCourt, skillLevel ?? null, location ?? null, description ?? null, startDate ?? null, createdBy]);
            return res.status(201).json({ league: rowToLeague(result.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    app.get("/leagues", async (_req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`SELECT * FROM ${s}.leagues ORDER BY created_at DESC`);
            return res.json({ leagues: result.rows.map(rowToLeague) });
        }
        finally {
            client.release();
        }
    });
    app.get("/leagues/:id", async (req, res) => {
        const client = await pool.connect();
        try {
            const [leagueRes, regRes, weeksRes] = await Promise.all([
                client.query(`SELECT * FROM ${s}.leagues WHERE id=$1`, [req.params.id]),
                client.query(`
          SELECT lr.*, u.name AS player_name, p.name AS partner_name
          FROM ${s}.league_registrations lr
          JOIN ${s}.users u ON u.id = lr.player_id
          LEFT JOIN ${s}.users p ON p.id = lr.partner_id
          WHERE lr.league_id=$1 ORDER BY lr.registered_at ASC`, [req.params.id]),
                client.query(`SELECT * FROM ${s}.league_weeks WHERE league_id=$1 ORDER BY week_number ASC`, [req.params.id])
            ]);
            if (leagueRes.rows.length === 0)
                return res.status(404).json({ message: "League not found." });
            const registrations = regRes.rows.map(r => ({
                id: r.id, leagueId: r.league_id, playerId: r.player_id, playerName: r.player_name,
                partnerId: r.partner_id ?? undefined, partnerName: r.partner_name ?? undefined,
                status: r.status, registeredAt: r.registered_at
            }));
            const weeks = weeksRes.rows.map(rowToLeagueWeek);
            return res.json({ league: { ...rowToLeague(leagueRes.rows[0]), registrations, weeks } });
        }
        finally {
            client.release();
        }
    });
    app.post("/leagues/:id/register", async (req, res) => {
        const bodySchema = z.object({ userId: z.string(), partnerId: z.string().optional() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid registration payload." });
        const client = await pool.connect();
        try {
            const lRes = await client.query(`SELECT * FROM ${s}.leagues WHERE id=$1`, [req.params.id]);
            if (lRes.rows.length === 0)
                return res.status(404).json({ message: "League not found." });
            const clubId = lRes.rows[0].club_id;
            if (clubId) {
                const clubRes = await client.query(`SELECT member_ids FROM ${s}.clubs WHERE id=$1`, [clubId]);
                if (clubRes.rows.length === 0)
                    return res.status(404).json({ message: "League club not found." });
                if (!(clubRes.rows[0].member_ids ?? []).includes(parsed.data.userId)) {
                    return res.status(403).json({ message: "You must be a member of this club to join the league." });
                }
            }
            const existing = await client.query(`SELECT id FROM ${s}.league_registrations WHERE league_id=$1 AND player_id=$2`, [req.params.id, parsed.data.userId]);
            if (existing.rows.length > 0)
                return res.status(409).json({ message: "Already registered." });
            const regId = `lr_${nanoid(8)}`;
            await client.query(`INSERT INTO ${s}.league_registrations (id, league_id, player_id, partner_id) VALUES ($1,$2,$3,$4)`, [regId, req.params.id, parsed.data.userId, parsed.data.partnerId ?? null]);
            return res.status(201).json({ message: "Registered.", registrationId: regId });
        }
        finally {
            client.release();
        }
    });
    app.post("/leagues/:id/generate-week", async (req, res) => {
        const bodySchema = z.object({ organizerId: z.string(), scheduledAt: z.string().optional() });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const lRes = await client.query(`SELECT * FROM ${s}.leagues WHERE id=$1`, [req.params.id]);
            if (lRes.rows.length === 0)
                return res.status(404).json({ message: "League not found." });
            if (lRes.rows[0].created_by !== parsed.data.organizerId) {
                return res.status(403).json({ message: "Only the organizer can generate weeks." });
            }
            const lastWeekRes = await client.query(`SELECT MAX(week_number) AS max_week FROM ${s}.league_weeks WHERE league_id=$1`, [req.params.id]);
            const nextWeek = (lastWeekRes.rows[0].max_week ?? 0) + 1;
            if (nextWeek > lRes.rows[0].duration_weeks) {
                return res.status(409).json({ message: "Season is complete. All weeks have been generated." });
            }
            const weekId = `lw_${nanoid(8)}`;
            await client.query(`INSERT INTO ${s}.league_weeks (id, league_id, week_number, scheduled_at) VALUES ($1,$2,$3,$4)`, [weekId, req.params.id, nextWeek, parsed.data.scheduledAt ?? null]);
            // Generate court assignments based on standings
            const regsRes = await client.query(`SELECT lr.player_id FROM ${s}.league_registrations lr WHERE lr.league_id=$1 AND lr.status='CONFIRMED' ORDER BY lr.registered_at ASC`, [req.params.id]);
            const playerIds = regsRes.rows.map((r) => r.player_id);
            // Compute standings to determine court order
            const resultsRes = await client.query(`SELECT player_id, SUM(wins) AS total_wins, SUM(points_scored) AS total_pts
         FROM ${s}.league_week_results WHERE league_id=$1
         GROUP BY player_id`, [req.params.id]);
            const statsMap = new Map();
            for (const r of resultsRes.rows) {
                statsMap.set(r.player_id, { wins: parseInt(r.total_wins) || 0, pts: parseInt(r.total_pts) || 0 });
            }
            const sortedPlayers = [...playerIds].sort((a, b) => {
                const sa = statsMap.get(a) ?? { wins: 0, pts: 0 };
                const sb = statsMap.get(b) ?? { wins: 0, pts: 0 };
                return sb.wins - sa.wins || sb.pts - sa.pts;
            });
            const ppc = lRes.rows[0].players_per_court;
            const insertValues = [];
            sortedPlayers.forEach((pid, idx) => {
                const court = Math.floor(idx / ppc) + 1;
                insertValues.push([`lwr_${nanoid(8)}`, weekId, req.params.id, pid, court]);
            });
            for (const row of insertValues) {
                await client.query(`INSERT INTO ${s}.league_week_results (id, week_id, league_id, player_id, court) VALUES ($1,$2,$3,$4,$5)`, row);
            }
            return res.status(201).json({ message: `Week ${nextWeek} generated.`, weekId, courts: Math.ceil(sortedPlayers.length / ppc) });
        }
        finally {
            client.release();
        }
    });
    app.get("/league-weeks/:weekId/results", async (req, res) => {
        const client = await pool.connect();
        try {
            const result = await client.query(`
        SELECT lwr.*, u.name AS player_name
        FROM ${s}.league_week_results lwr
        JOIN ${s}.users u ON u.id = lwr.player_id
        WHERE lwr.week_id=$1 ORDER BY lwr.court ASC, lwr.wins DESC, lwr.points_scored DESC`, [req.params.weekId]);
            return res.json({ results: result.rows.map(r => ({
                    id: r.id, weekId: r.week_id, leagueId: r.league_id,
                    playerId: r.player_id, playerName: r.player_name,
                    court: r.court, wins: r.wins, pointsScored: r.points_scored,
                    pointsAgainst: r.points_against, attended: r.attended
                })) });
        }
        finally {
            client.release();
        }
    });
    app.patch("/league-week-results/:resultId", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            wins: z.number().int().min(0).optional(),
            pointsScored: z.number().int().min(0).optional(),
            pointsAgainst: z.number().int().min(0).optional(),
            attended: z.boolean().optional()
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const rRes = await client.query(`SELECT lwr.*, l.created_by FROM ${s}.league_week_results lwr
         JOIN ${s}.leagues l ON l.id = lwr.league_id WHERE lwr.id=$1`, [req.params.resultId]);
            if (rRes.rows.length === 0)
                return res.status(404).json({ message: "Result not found." });
            if (rRes.rows[0].created_by !== parsed.data.organizerId) {
                return res.status(403).json({ message: "Only the league organizer can edit results." });
            }
            const { wins, pointsScored, pointsAgainst, attended } = parsed.data;
            await client.query(`UPDATE ${s}.league_week_results SET
           wins = COALESCE($1, wins),
           points_scored = COALESCE($2, points_scored),
           points_against = COALESCE($3, points_against),
           attended = COALESCE($4, attended)
         WHERE id=$5`, [wins ?? null, pointsScored ?? null, pointsAgainst ?? null, attended ?? null, req.params.resultId]);
            return res.json({ message: "Result updated." });
        }
        finally {
            client.release();
        }
    });
    app.patch("/leagues/:id/status", async (req, res) => {
        const bodySchema = z.object({
            organizerId: z.string(),
            status: z.enum(["REGISTRATION", "ACTIVE", "COMPLETED"])
        });
        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid payload." });
        const client = await pool.connect();
        try {
            const lRes = await client.query(`SELECT created_by FROM ${s}.leagues WHERE id=$1`, [req.params.id]);
            if (lRes.rows.length === 0)
                return res.status(404).json({ message: "League not found." });
            if (lRes.rows[0].created_by !== parsed.data.organizerId) {
                return res.status(403).json({ message: "Only the organizer can update league status." });
            }
            await client.query(`UPDATE ${s}.leagues SET status=$1 WHERE id=$2`, [parsed.data.status, req.params.id]);
            return res.json({ message: `Status updated to ${parsed.data.status}.` });
        }
        finally {
            client.release();
        }
    });
    app.get("/leagues/:id/standings", async (req, res) => {
        const client = await pool.connect();
        try {
            const lRes = await client.query(`SELECT * FROM ${s}.leagues WHERE id=$1`, [req.params.id]);
            if (lRes.rows.length === 0)
                return res.status(404).json({ message: "League not found." });
            const dropWeeks = lRes.rows[0].drop_weeks;
            // Get all results for this league, per player per week
            const resultsRes = await client.query(`
        SELECT lwr.player_id, u.name AS player_name,
               lw.week_number, lwr.wins, lwr.points_scored, lwr.points_against, lwr.attended
        FROM ${s}.league_week_results lwr
        JOIN ${s}.league_weeks lw ON lw.id = lwr.week_id
        JOIN ${s}.users u ON u.id = lwr.player_id
        WHERE lwr.league_id=$1 AND lw.status='COMPLETED'
        ORDER BY lwr.player_id, lw.week_number ASC`, [req.params.id]);
            // Group by player
            const playerMap = new Map();
            for (const r of resultsRes.rows) {
                if (!playerMap.has(r.player_id))
                    playerMap.set(r.player_id, { name: r.player_name, weeks: [] });
                playerMap.get(r.player_id).weeks.push({
                    week: r.week_number, wins: parseInt(r.wins) || 0,
                    pts: parseInt(r.points_scored) || 0, attended: r.attended
                });
            }
            const standings = [...playerMap.entries()].map(([playerId, data]) => {
                const weekScores = data.weeks.map(w => w.wins).sort((a, b) => a - b);
                // Drop N lowest weeks
                const dropped = weekScores.slice(0, dropWeeks);
                const totalWins = weekScores.slice(dropWeeks).reduce((s, v) => s + v, 0);
                const totalPts = data.weeks
                    .sort((a, b) => a.wins - b.wins)
                    .slice(dropWeeks)
                    .reduce((s, w) => s + w.pts, 0);
                const weeksPlayed = data.weeks.filter(w => w.attended).length;
                return {
                    playerId, playerName: data.name,
                    totalWins, totalPoints: totalPts,
                    weeksPlayed, droppedWeeks: dropped.length
                };
            }).sort((a, b) => b.totalWins - a.totalWins || b.totalPoints - a.totalPoints);
            return res.json({ standings });
        }
        finally {
            client.release();
        }
    });
    registerQuickPlayRoutes(app);
    return app;
}
// ── Row mappers ───────────────────────────────────────────────────────────────
function rowToUser(row) {
    return {
        id: row.id,
        name: row.name,
        email: row.email ?? undefined,
        phone: row.phone ?? undefined,
        duprId: row.dupr_id ?? undefined,
        duprRating: row.dupr_rating != null ? parseFloat(row.dupr_rating) : undefined,
        duprRatingSingles: row.dupr_rating_singles != null ? parseFloat(row.dupr_rating_singles) : undefined,
        duprRatingDoubles: row.dupr_rating_doubles != null ? parseFloat(row.dupr_rating_doubles) : undefined,
        duprRatingMixed: row.dupr_rating_mixed != null ? parseFloat(row.dupr_rating_mixed) : undefined,
        externalId: row.external_id ?? undefined,
        buddyIds: row.buddy_ids ?? []
    };
}
function rowToClub(row) {
    return {
        id: row.id,
        name: row.name,
        description: row.description ?? undefined,
        createdBy: row.created_by,
        memberIds: row.member_ids ?? [],
        privacy: row.privacy ?? "PUBLIC",
        allowDirectJoin: row.allow_direct_join !== false,
        location: row.location ?? undefined,
        joinCode: row.join_code ?? undefined
    };
}
function rowToSession(row) {
    return {
        id: row.id,
        clubId: row.club_id,
        name: row.name,
        sessionType: row.session_type,
        format: row.format,
        skillMin: row.skill_min ?? undefined,
        skillMax: row.skill_max ?? undefined,
        status: row.status,
        createdBy: row.created_by,
        scheduledAt: row.scheduled_at ?? undefined,
        createdAt: row.created_at
    };
}
function generateJoinCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}
function rowToLeague(row) {
    return {
        id: row.id,
        name: row.name,
        clubId: row.club_id ?? undefined,
        format: row.format,
        durationWeeks: row.duration_weeks,
        dropWeeks: row.drop_weeks,
        playersPerCourt: row.players_per_court,
        skillLevel: row.skill_level ?? undefined,
        location: row.location ?? undefined,
        description: row.description ?? undefined,
        startDate: row.start_date ?? undefined,
        status: row.status,
        createdBy: row.created_by,
        createdAt: row.created_at
    };
}
function rowToLeagueWeek(row) {
    return {
        id: row.id,
        leagueId: row.league_id,
        weekNumber: row.week_number,
        scheduledAt: row.scheduled_at ?? undefined,
        status: row.status,
        createdAt: row.created_at
    };
}
function rowToGame(row) {
    return {
        id: row.id,
        type: row.type,
        format: row.format,
        tournamentId: row.tournament_id ?? undefined,
        clubId: row.club_id ?? undefined,
        createdBy: row.created_by,
        participantIds: row.participant_ids ?? [],
        score: row.score,
        createdAt: row.created_at
    };
}
function rowToTournament(row) {
    return {
        id: row.id,
        name: row.name,
        eventType: row.event_type,
        format: row.format ?? "ROUND_ROBIN",
        skillLevel: row.skill_level ?? undefined,
        ageBracket: row.age_bracket ?? "OPEN",
        maxTeams: row.max_teams ?? undefined,
        location: row.location ?? undefined,
        startDate: row.start_date ?? undefined,
        endDate: row.end_date ?? undefined,
        registrationStartDate: row.registration_start_date ?? undefined,
        registrationEndDate: row.registration_end_date ?? undefined,
        withdrawDeadline: row.withdraw_deadline ?? undefined,
        description: row.description ?? undefined,
        roundRobinType: row.round_robin_type ?? "FIXED",
        clubId: row.club_id ?? undefined,
        createdBy: row.created_by,
        participantIds: row.participant_ids ?? [],
        status: row.status,
        isDuprReported: row.is_dupr_reported ?? false,
        registrationClosed: row.registration_closed ?? false,
        cancelledReason: row.cancelled_reason ?? undefined,
        cancelledAt: row.cancelled_at ?? undefined,
        createdAt: row.created_at
    };
}
function rowToTournamentEvent(row) {
    return {
        id: row.id,
        tournamentId: row.tournament_id,
        eventType: row.event_type,
        skillLevel: row.skill_level,
        ageBracket: row.age_bracket,
        rrFinalized: row.rr_finalized ?? false,
        scheduleFinalized: row.schedule_finalized ?? false,
        groupsFinalized: row.groups_finalized ?? false,
        createdAt: row.created_at
    };
}
function rowToMatch(row) {
    return {
        id: row.id,
        tournamentId: row.tournament_id,
        tournamentEventId: row.tournament_event_id ?? undefined,
        roundNumber: row.round_number,
        matchNumber: row.match_number,
        bracket: row.bracket,
        court: row.court ?? undefined,
        team1Ids: row.team1_ids ?? [],
        team2Ids: row.team2_ids ?? [],
        scoreTeam1: row.score_team1 ?? undefined,
        scoreTeam2: row.score_team2 ?? undefined,
        scoreRaw: row.score_raw ?? undefined,
        winnerIds: row.winner_ids ?? undefined,
        status: row.status,
        reportedBy: row.reported_by ?? undefined,
        confirmedBy: row.confirmed_by ?? undefined,
        createdAt: row.created_at,
        confirmedAt: row.confirmed_at ?? undefined,
        groupId: row.group_id ?? undefined,
        subDivisionId: row.sub_division_id ?? undefined,
        scheduledAt: row.scheduled_at ?? undefined
    };
}
function seededBracketOrder(n) {
    if (n === 1)
        return [1];
    const half = seededBracketOrder(n / 2);
    return half.flatMap(s => [s, n + 1 - s]);
}
function generateSeededBracketMatches(teams) {
    const n = teams.length;
    if (n < 2)
        return [];
    let size = 1;
    while (size < n)
        size *= 2;
    const order = seededBracketOrder(size);
    const matches = [];
    let matchNum = 0;
    // Round 1: actual seeded matchups (skip pure bye matches)
    for (let i = 0; i < size; i += 2) {
        const s1 = order[i] - 1;
        const s2 = order[i + 1] - 1;
        const t1 = s1 < n ? teams[s1] : null;
        const t2 = s2 < n ? teams[s2] : null;
        if (!t1 || !t2)
            continue; // skip byes
        matchNum++;
        matches.push({ roundNumber: 1, matchNumber: matchNum, bracket: "BRACKET", team1Ids: t1, team2Ids: t2 });
    }
    // Subsequent rounds: placeholder matches (empty teams)
    let prevCount = matchNum;
    let round = 2;
    while (prevCount > 1) {
        const count = Math.ceil(prevCount / 2);
        for (let i = 0; i < count; i++) {
            matchNum++;
            matches.push({ roundNumber: round, matchNumber: matchNum, bracket: "BRACKET", team1Ids: [], team2Ids: [] });
        }
        prevCount = count;
        round++;
    }
    return matches;
}
function generateRoundRobinMatches(teams) {
    const n = teams.length;
    const working = n % 2 !== 0 ? [...teams, ["__bye__"]] : [...teams];
    const N = working.length;
    const matches = [];
    let matchNum = 0;
    const rotating = working.slice(1);
    for (let round = 0; round < N - 1; round++) {
        const roundTeams = [working[0], ...rotating];
        for (let i = 0; i < N / 2; i++) {
            const t1 = roundTeams[i];
            const t2 = roundTeams[N - 1 - i];
            if (t1.includes("__bye__") || t2.includes("__bye__"))
                continue;
            matchNum++;
            matches.push({ roundNumber: round + 1, matchNumber: matchNum, bracket: "MAIN", team1Ids: t1, team2Ids: t2 });
        }
        rotating.unshift(rotating.pop());
    }
    return matches;
}
function generateSingleEliminationBracket(teams) {
    let size = 1;
    while (size < teams.length)
        size *= 2;
    const padded = [...teams];
    while (padded.length < size)
        padded.push(["__bye__"]);
    const matches = [];
    let matchNum = 0;
    for (let i = 0; i < size / 2; i++) {
        const t1 = padded[i * 2];
        const t2 = padded[i * 2 + 1];
        if (t1.includes("__bye__") || t2.includes("__bye__"))
            continue;
        matchNum++;
        matches.push({ roundNumber: 1, matchNumber: matchNum, bracket: "WINNERS", team1Ids: t1, team2Ids: t2 });
    }
    return matches;
}
// Generates all rounds of a single-elimination playoff bracket.
// Round 1 has real teams; subsequent rounds have empty TBD slots.
// Builds the seeded slot order for a bracket of size n (must be power of 2).
// Ensures seed 1 vs seed n, seed 4 vs seed n/2+1, etc., with winners meeting
// the "easy" path opponents in later rounds (standard single-elim seeding).
function seededSlots(n) {
    if (n === 2)
        return [0, 1];
    const prev = seededSlots(n / 2);
    const result = [];
    for (const s of prev) {
        result.push(s);
        result.push(n - 1 - s);
    }
    return result;
}
function generatePlayoffBracket(teams) {
    let size = 1;
    while (size < teams.length)
        size *= 2;
    const padded = [...teams];
    while (padded.length < size)
        padded.push(["__bye__"]);
    const totalRounds = Math.log2(size);
    const matches = [];
    let matchNum = 0;
    // Round 1: seeded matchups — #1 vs #n, #4 vs #(n/2+1), #2 vs #(n-1), #3 vs #(n-2), …
    // seededSlots gives slot indices interleaved so that consecutive pairs feed the same SF match.
    const slots = seededSlots(size);
    for (let i = 0; i < size / 2; i++) {
        const t1 = padded[slots[i * 2]];
        const t2 = padded[slots[i * 2 + 1]];
        matchNum++;
        if (t1.includes("__bye__") || t2.includes("__bye__"))
            continue; // auto-advance, no match
        matches.push({ roundNumber: 1, matchNumber: matchNum, bracket: "PLAYOFF", team1Ids: t1, team2Ids: t2 });
    }
    // Subsequent rounds: TBD placeholder matches
    let matchesInRound = Math.floor(size / 4);
    for (let round = 2; round <= totalRounds; round++) {
        for (let i = 0; i < matchesInRound; i++) {
            matchNum++;
            matches.push({ roundNumber: round, matchNumber: matchNum, bracket: "PLAYOFF", team1Ids: [], team2Ids: [] });
        }
        matchesInRound = Math.max(0, Math.floor(matchesInRound / 2));
    }
    return matches;
}
// ── Quick Play schedule helpers ───────────────────────────────────────────────
function gcd(a, b) {
    while (b !== 0) {
        [a, b] = [b, a % b];
    }
    return a;
}
// SWITCH partner-rotation scheduler.
// Each round, pick team assignments that minimise partner-repetition (prefer novel partnerships),
// with a secondary tiebreak on play-count balance. Runs round-by-round; terminates when
// all players hit maxGamesPerPlayer (if set) or every unique pair has partnered at least once.
function buildSwitchSchedule(ids, courts, maxGamesPerPlayer) {
    if (ids.length < 4)
        return [];
    const partnerCount = new Map();
    const playCount = new Map();
    ids.forEach(id => playCount.set(id, 0));
    const pk = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    const getPC = (a, b) => partnerCount.get(pk(a, b)) ?? 0;
    const incPC = (a, b) => { const key = pk(a, b); partnerCount.set(key, (partnerCount.get(key) ?? 0) + 1); };
    const N = ids.length;
    const totalPairs = (N * (N - 1)) / 2;
    const rounds = [];
    for (let r = 0; r < 500; r++) {
        const eligible = maxGamesPerPlayer > 0
            ? ids.filter(id => (playCount.get(id) ?? 0) < maxGamesPerPlayer)
            : [...ids];
        if (eligible.length < 4)
            break;
        const slot = [];
        const usedThisRound = new Set();
        for (let ci = 0; ci < courts.length; ci++) {
            const avail = eligible.filter(id => !usedThisRound.has(id));
            if (avail.length < 4)
                break;
            // Sort by play count ascending so under-played get priority; search top 8 for performance
            const cands = [...avail]
                .sort((a, b) => (playCount.get(a) ?? 0) - (playCount.get(b) ?? 0))
                .slice(0, Math.min(avail.length, 8));
            const cn = cands.length;
            let bestScore = Infinity;
            let bestT1 = null;
            let bestT2 = null;
            for (let i = 0; i < cn - 3; i++) {
                for (let j = i + 1; j < cn - 2; j++) {
                    for (let k = j + 1; k < cn - 1; k++) {
                        for (let l = k + 1; l < cn; l++) {
                            const p = [cands[i], cands[j], cands[k], cands[l]];
                            const playSum = p.reduce((s, id) => s + (playCount.get(id) ?? 0), 0);
                            for (const [ta, tb] of [
                                [[p[0], p[1]], [p[2], p[3]]],
                                [[p[0], p[2]], [p[1], p[3]]],
                                [[p[0], p[3]], [p[1], p[2]]]
                            ]) {
                                // 1000× weight on partner repeats ensures novelty always wins over balance
                                const score = getPC(ta[0], ta[1]) * 1000 + getPC(tb[0], tb[1]) * 1000 + playSum;
                                if (score < bestScore) {
                                    bestScore = score;
                                    bestT1 = [...ta];
                                    bestT2 = [...tb];
                                }
                            }
                        }
                    }
                }
            }
            if (!bestT1 || !bestT2)
                break;
            slot.push({ t1: bestT1, t2: bestT2, court: courts[ci] });
            [...bestT1, ...bestT2].forEach(id => usedThisRound.add(id));
        }
        if (slot.length === 0)
            break;
        for (const g of slot) {
            incPC(g.t1[0], g.t1[1]);
            incPC(g.t2[0], g.t2[1]);
            [...g.t1, ...g.t2].forEach(id => playCount.set(id, (playCount.get(id) ?? 0) + 1));
        }
        rounds.push(slot);
        if (maxGamesPerPlayer > 0) {
            if (ids.every(id => (playCount.get(id) ?? 0) >= maxGamesPerPlayer))
                break;
        }
        else {
            // Stop after one full partner-rotation cycle
            const coveredPairs = [...partnerCount.values()].filter(v => v > 0).length;
            if (coveredPairs >= totalPairs)
                break;
        }
    }
    return rounds;
}
// Round-robin pairs using circle method; returns ordered list of {t1, t2} pairs.
// Generate all unique doubles matchups for SWITCH format: every (pair A) vs (pair B) where all 4 distinct.
// No repeated opponent pairing. Returns matches in a deterministic order for even distribution.
function switchDoublesMatches(ids) {
    const n = ids.length;
    const matches = [];
    const seen = new Set();
    for (let a = 0; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
            for (let c = 0; c < n; c++) {
                if (c === a || c === b)
                    continue;
                for (let d = c + 1; d < n; d++) {
                    if (d === a || d === b)
                        continue;
                    // canonical key: smaller team first (by first index)
                    const key = a < c
                        ? `${a},${b}|${c},${d}`
                        : `${c},${d}|${a},${b}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        matches.push({ t1: [ids[a], ids[b]], t2: [ids[c], ids[d]] });
                    }
                }
            }
        }
    }
    return matches;
}
function roundRobinPairs(ids) {
    const n = ids.length;
    const arr = n % 2 === 0 ? [...ids] : [...ids, "__bye__"];
    const m = arr.length;
    const pairs = [];
    for (let r = 0; r < m - 1; r++) {
        for (let i = 0; i < m / 2; i++) {
            const a = arr[i];
            const b = arr[m - 1 - i];
            if (a !== "__bye__" && b !== "__bye__")
                pairs.push({ t1: a, t2: b });
        }
        // rotate: keep arr[0] fixed, rotate rest right
        const last = arr[m - 1];
        arr.splice(m - 1, 1);
        arr.splice(1, 0, last);
    }
    return pairs;
}
// Assign pairs to balanced slots across k courts.
// Each slot: no player appears twice. Players with fewer cumulative games and more rest
// are prioritised so the schedule is as even as possible.
// maxGamesPerPlayer = 0 means no cap (use all pairs).
function assignCourts(pairs, courts, maxGamesPerPlayer = 0) {
    const k = courts.length;
    const remaining = [...pairs];
    const slots = [];
    const playCount = new Map();
    const lastRound = new Map();
    let round = 0;
    while (remaining.length > 0) {
        // When a cap is set, skip matches where any player already hit the limit
        const candidates = maxGamesPerPlayer > 0
            ? remaining.filter(p => [...p.t1, ...p.t2].every(id => (playCount.get(id) ?? 0) < maxGamesPerPlayer))
            : remaining;
        if (candidates.length === 0)
            break;
        // Rank candidates: lowest score = highest priority.
        // Factors per player: (a) fewer games → lower score,
        //                     (b) played within last 1 round → penalty (enforce rest).
        candidates.sort((a, b) => {
            const matchScore = (m) => [...m.t1, ...m.t2].reduce((s, id) => {
                const pc = playCount.get(id) ?? 0;
                const gap = round - (lastRound.get(id) ?? -99);
                return s + pc * 100 + (gap < 2 ? (2 - gap) * 40 : 0);
            }, 0);
            return matchScore(a) - matchScore(b);
        });
        const slot = [];
        const used = new Set();
        const picked = new Set();
        let ci = 0;
        for (const p of candidates) {
            if (ci >= k)
                break;
            const all = [...p.t1, ...p.t2];
            if (all.every(id => !used.has(id))) {
                slot.push({ ...p, court: courts[ci++] });
                all.forEach(id => used.add(id));
                picked.add(p);
            }
        }
        if (slot.length === 0)
            break;
        // Remove picked matches from remaining (by reference)
        for (let i = remaining.length - 1; i >= 0; i--) {
            if (picked.has(remaining[i]))
                remaining.splice(i, 1);
        }
        for (const g of slot) {
            [...g.t1, ...g.t2].forEach(id => {
                playCount.set(id, (playCount.get(id) ?? 0) + 1);
                lastRound.set(id, round);
            });
        }
        slots.push(slot);
        round++;
    }
    return slots;
}
// ── Quick Play routes ─────────────────────────────────────────────────────────
// Inline in createApp; we patch it on the returned app object instead.
// These are added at the end of the module and registered when createApp() is called.
// They're written as standalone functions and added to app inside createApp().
function registerQuickPlayRoutes(app) {
    const qs = `"${process.env.DB_SCHEMA || "GoPickle"}"`;
    function rowToQpSession(row) {
        return {
            id: row.id,
            name: row.name,
            format: row.format,
            rrType: row.rr_type,
            courtCount: row.court_count,
            courtLabels: row.court_labels ?? [],
            playerIds: row.player_ids ?? [],
            guestNames: (row.guest_names ?? []),
            placements: (row.placements ?? []),
            matchesPerPlayer: row.matches_per_player ?? 0,
            setsPerMatch: row.sets_per_match ?? 1,
            teams: Array.isArray(row.teams) ? row.teams : [],
            status: row.status,
            createdBy: row.created_by,
            createdAt: row.created_at
        };
    }
    function rowToQpMatch(row) {
        let setScores;
        if (row.score_raw) {
            try {
                setScores = JSON.parse(row.score_raw);
            }
            catch { /* ignore */ }
        }
        return {
            id: row.id,
            sessionId: row.session_id,
            roundNumber: row.round_number,
            court: row.court_label ?? undefined,
            team1Ids: row.team1_ids ?? [],
            team2Ids: row.team2_ids ?? [],
            scoreTeam1: row.score_team1 ?? undefined,
            scoreTeam2: row.score_team2 ?? undefined,
            setScores,
            winnerIds: row.winner_ids ?? undefined,
            status: row.status,
            isPlayoff: row.is_playoff ?? false
        };
    }
    // POST /quick-play  — create session
    app.post("/quick-play", async (req, res) => {
        const schema = z.object({
            createdBy: z.string(),
            name: z.string().min(1),
            format: z.enum(["SINGLES", "ROUND_ROBIN"]).default("ROUND_ROBIN"),
            rrType: z.enum(["SET", "SWITCH"]).default("SET"),
            courtCount: z.number().int().min(1).max(20).default(1),
            courtLabels: z.array(z.string()).optional(),
            playerIds: z.array(z.string()).default([]),
            guestNames: z.array(z.string()).default([]),
            matchesPerPlayer: z.number().int().min(0).default(0),
            setsPerMatch: z.number().int().min(1).max(5).default(1)
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid input." });
        const d = parsed.data;
        const courts = d.courtLabels?.length ? d.courtLabels : Array.from({ length: d.courtCount }, (_, i) => `Court ${i + 1}`);
        const guests = d.guestNames.map(n => ({ id: `g_${nanoid(6)}`, name: n.trim() }));
        const client = await pool.connect();
        try {
            const id = `qp_${nanoid(8)}`;
            const res2 = await client.query(`INSERT INTO ${qs}.quick_play_sessions (id,name,format,rr_type,court_count,court_labels,player_ids,guest_names,created_by,matches_per_player,sets_per_match)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [id, d.name, d.format, d.rrType, courts.length, courts, d.playerIds, JSON.stringify(guests), d.createdBy, d.matchesPerPlayer, d.setsPerMatch]);
            return res.status(201).json({ session: rowToQpSession(res2.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    // GET /quick-play  — list sessions
    app.get("/quick-play", async (_req, res) => {
        const client = await pool.connect();
        try {
            const r = await client.query(`SELECT * FROM ${qs}.quick_play_sessions ORDER BY created_at DESC`);
            return res.json({ sessions: r.rows.map(rowToQpSession) });
        }
        finally {
            client.release();
        }
    });
    // GET /quick-play/:id  — detail with matches
    app.get("/quick-play/:id", async (req, res) => {
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Session not found." });
            const sess = rowToQpSession(sr.rows[0]);
            const mr = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 ORDER BY round_number, court_label`, [req.params.id]);
            // Fetch names for all registered (non-guest) player IDs
            const playerNames = {};
            if (sess.playerIds.length > 0) {
                const nr = await client.query(`SELECT id, name FROM ${qs}.users WHERE id = ANY($1)`, [sess.playerIds]);
                for (const row of nr.rows)
                    playerNames[row.id] = row.name;
            }
            return res.json({ session: sess, matches: mr.rows.map(rowToQpMatch), playerNames });
        }
        finally {
            client.release();
        }
    });
    // PATCH /quick-play/:id/players  — replace full player + guest list, or add/remove one entry
    // Body options:
    //   { playerIds, guestNames }          — replace both lists wholesale
    //   { addPlayerId }                     — append one registered player
    //   { removePlayerId }                  — remove one registered player
    //   { addGuestName }                    — append one guest (gets a new id)
    //   { removeGuestId }                   — remove one guest by id
    app.patch("/quick-play/:id/players", async (req, res) => {
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            if (!['SETUP', 'SCHEDULED'].includes(sr.rows[0].status)) {
                return res.status(400).json({ message: "Cannot edit players after schedule is finalized." });
            }
            const sess = rowToQpSession(sr.rows[0]);
            let playerIds = sess.playerIds;
            let guests = sess.guestNames;
            const b = req.body;
            if (b.addPlayerId) {
                if (!playerIds.includes(b.addPlayerId))
                    playerIds = [...playerIds, b.addPlayerId];
            }
            else if (b.removePlayerId) {
                playerIds = playerIds.filter((id) => id !== b.removePlayerId);
            }
            else if (b.addGuestName) {
                guests = [...guests, { id: `g_${nanoid(6)}`, name: String(b.addGuestName).trim() }];
            }
            else if (b.removeGuestId) {
                guests = guests.filter((g) => g.id !== b.removeGuestId);
            }
            else {
                // Full replace
                const schema = z.object({ playerIds: z.array(z.string()).optional(), guestNames: z.array(z.string()).optional() });
                const p = schema.safeParse(b);
                if (!p.success)
                    return res.status(400).json({ message: "Invalid input." });
                playerIds = p.data.playerIds ?? playerIds;
                guests = p.data.guestNames != null
                    ? p.data.guestNames.map(n => ({ id: `g_${nanoid(6)}`, name: n.trim() }))
                    : guests;
            }
            await client.query(`UPDATE ${qs}.quick_play_sessions SET player_ids=$1, guest_names=$2 WHERE id=$3`, [playerIds, JSON.stringify(guests), req.params.id]);
            const updated = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            return res.json({ session: rowToQpSession(updated.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    // PATCH /quick-play/:id/settings  — update courts / matchesPerPlayer / setsPerMatch (SETUP or SCHEDULED only)
    app.patch("/quick-play/:id/settings", async (req, res) => {
        const schema = z.object({
            courtCount: z.number().int().min(1).max(20).optional(),
            courtLabels: z.array(z.string()).optional(),
            matchesPerPlayer: z.number().int().min(0).optional(),
            setsPerMatch: z.number().int().min(1).max(5).optional()
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid input." });
        const d = parsed.data;
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            if (!['SETUP', 'SCHEDULED'].includes(sr.rows[0].status)) {
                return res.status(400).json({ message: "Cannot edit settings after schedule is finalized." });
            }
            const sess = rowToQpSession(sr.rows[0]);
            const newCount = d.courtCount ?? sess.courtCount;
            const newLabels = d.courtLabels ?? sess.courtLabels;
            const effectiveLabels = newLabels.length > 0 ? newLabels : Array.from({ length: newCount }, (_, i) => `Court ${i + 1}`);
            const newMpp = d.matchesPerPlayer ?? sess.matchesPerPlayer;
            const newSpm = d.setsPerMatch ?? sess.setsPerMatch;
            await client.query(`UPDATE ${qs}.quick_play_sessions SET court_count=$1, court_labels=$2, matches_per_player=$3, sets_per_match=$4 WHERE id=$5`, [effectiveLabels.length, effectiveLabels, newMpp, newSpm, req.params.id]);
            const updated = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            return res.json({ session: rowToQpSession(updated.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    // PATCH /quick-play/:id/teams  — save partner pairings for SET format
    app.patch("/quick-play/:id/teams", async (req, res) => {
        const schema = z.object({ teams: z.array(z.array(z.string()).length(2)) });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid teams format." });
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            if (!['SETUP', 'SCHEDULED'].includes(sr.rows[0].status)) {
                return res.status(400).json({ message: "Cannot change teams after session is active." });
            }
            await client.query(`UPDATE ${qs}.quick_play_sessions SET teams=$1::jsonb WHERE id=$2`, [JSON.stringify(parsed.data.teams), req.params.id]);
            const updated = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            return res.json({ session: rowToQpSession(updated.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    // POST /quick-play/:id/generate  — generate round-robin schedule
    app.post("/quick-play/:id/generate", async (req, res) => {
        const schema = z.object({ organizerId: z.string() });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid input." });
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            const sess = rowToQpSession(sr.rows[0]);
            const allIds = [
                ...sess.playerIds,
                ...sess.guestNames.map(g => g.id)
            ];
            if (allIds.length < 2)
                return res.status(400).json({ message: "Need at least 2 players." });
            const courts = sess.courtLabels.length > 0 ? sess.courtLabels : [`Court 1`];
            // Compute effective cap (rounded down to nearest equal-distribution step via GCD)
            let effectiveCap = sess.matchesPerPlayer > 0 ? sess.matchesPerPlayer : 0;
            if (effectiveCap > 0) {
                const N = allIds.length;
                const matchesPerRound = Math.min(courts.length, Math.floor(N / 4));
                if (matchesPerRound > 0) {
                    const denom = 4 * matchesPerRound;
                    const g = gcd(N, denom);
                    const step = denom / g;
                    const k = Math.floor(effectiveCap / step) * step;
                    effectiveCap = k > 0 ? k : step;
                }
            }
            // Build schedule
            let slots;
            if (sess.format === "SINGLES") {
                const pairs = roundRobinPairs(allIds);
                const rawPairs = pairs.map(p => ({ t1: [p.t1], t2: [p.t2] }));
                slots = assignCourts(rawPairs, courts, effectiveCap);
            }
            else if (sess.rrType === "SET") {
                const N = allIds.length;
                if (N % 2 !== 0) {
                    return res.status(400).json({ message: "Need an even number of players for Set Partners format." });
                }
                const storedTeams = sess.teams && sess.teams.length > 0 ? sess.teams : [];
                if (storedTeams.length * 2 !== N) {
                    return res.status(400).json({ message: "All players must be paired into teams before generating the schedule. Use Partner Setup to assign teams." });
                }
                const teams = storedTeams;
                const pairs = roundRobinPairs(teams.map((_, idx) => `t${idx}`));
                const rawPairs = pairs.map(p => ({
                    t1: teams[parseInt(p.t1.slice(1))],
                    t2: teams[parseInt(p.t2.slice(1))]
                }));
                slots = assignCourts(rawPairs, courts, effectiveCap);
            }
            else {
                // SWITCH: partner-rotation schedule — partner with each player before repeating
                slots = buildSwitchSchedule(allIds, courts, effectiveCap);
            }
            // Delete existing non-playoff matches then insert
            await client.query(`DELETE FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=FALSE`, [req.params.id]);
            for (let rIdx = 0; rIdx < slots.length; rIdx++) {
                for (const game of slots[rIdx]) {
                    await client.query(`INSERT INTO ${qs}.quick_play_matches (id,session_id,round_number,court_label,team1_ids,team2_ids,is_playoff)
             VALUES ($1,$2,$3,$4,$5,$6,FALSE)`, [`qpm_${nanoid(8)}`, req.params.id, rIdx + 1, game.court, game.t1, game.t2]);
                }
            }
            await client.query(`UPDATE ${qs}.quick_play_sessions SET status='SCHEDULED' WHERE id=$1`, [req.params.id]);
            const totalGames = slots.reduce((s, r) => s + r.length, 0);
            return res.json({ message: "Schedule generated.", rounds: slots.length, games: totalGames });
        }
        finally {
            client.release();
        }
    });
    // PATCH /quick-play/:id/finalize  — lock schedule so players can score
    app.patch("/quick-play/:id/finalize", async (req, res) => {
        const client = await pool.connect();
        try {
            await client.query(`UPDATE ${qs}.quick_play_sessions SET status='ACTIVE' WHERE id=$1`, [req.params.id]);
            return res.json({ message: "Session finalized. Players can now enter scores." });
        }
        finally {
            client.release();
        }
    });
    // DELETE /quick-play/matches/:matchId  — organizer deletes a match
    app.delete("/quick-play/matches/:matchId", async (req, res) => {
        const client = await pool.connect();
        try {
            await client.query(`DELETE FROM ${qs}.quick_play_matches WHERE id=$1`, [req.params.matchId]);
            return res.json({ message: "Match deleted." });
        }
        finally {
            client.release();
        }
    });
    // PATCH /quick-play/matches/:matchId  — organizer edits court/score
    app.patch("/quick-play/matches/:matchId", async (req, res) => {
        const schema = z.object({
            court: z.string().optional(),
            scoreTeam1: z.number().int().optional(),
            scoreTeam2: z.number().int().optional()
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid input." });
        const d = parsed.data;
        const client = await pool.connect();
        try {
            const mr = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE id=$1`, [req.params.matchId]);
            if (!mr.rows.length)
                return res.status(404).json({ message: "Match not found." });
            const m = mr.rows[0];
            const court = d.court ?? m.court_label;
            const score1 = d.scoreTeam1 ?? m.score_team1;
            const score2 = d.scoreTeam2 ?? m.score_team2;
            let winnerIds = m.winner_ids;
            let status = m.status;
            if (d.scoreTeam1 !== undefined && d.scoreTeam2 !== undefined) {
                winnerIds = d.scoreTeam1 > d.scoreTeam2 ? m.team1_ids : m.team2_ids;
                status = "CONFIRMED";
            }
            await client.query(`UPDATE ${qs}.quick_play_matches SET court_label=$1,score_team1=$2,score_team2=$3,winner_ids=$4,status=$5 WHERE id=$6`, [court, score1, score2, winnerIds, status, req.params.matchId]);
            const updated = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE id=$1`, [req.params.matchId]);
            return res.json({ match: rowToQpMatch(updated.rows[0]) });
        }
        finally {
            client.release();
        }
    });
    // POST /quick-play/matches/:matchId/score  — any player submits score
    app.post("/quick-play/matches/:matchId/score", async (req, res) => {
        // Accepts either { scoreTeam1, scoreTeam2 } (single set) or { sets: [[s1,s2],...] } (multi-set)
        const schema = z.union([
            z.object({ scoreTeam1: z.number().int(), scoreTeam2: z.number().int() }),
            z.object({ sets: z.array(z.tuple([z.number().int(), z.number().int()])).min(1) })
        ]);
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            return res.status(400).json({ message: "Invalid input." });
        const client = await pool.connect();
        try {
            const mr = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE id=$1`, [req.params.matchId]);
            if (!mr.rows.length)
                return res.status(404).json({ message: "Match not found." });
            const m = mr.rows[0];
            let scoreTeam1, scoreTeam2, scoreRaw = null;
            if ("sets" in parsed.data) {
                const sets = parsed.data.sets;
                scoreTeam1 = sets.filter(([a, b]) => a > b).length;
                scoreTeam2 = sets.filter(([a, b]) => b > a).length;
                // Tiebreak by total points if sets equal
                if (scoreTeam1 === scoreTeam2) {
                    const totA = sets.reduce((s, [a]) => s + a, 0);
                    const totB = sets.reduce((s, [, b]) => s + b, 0);
                    if (totA > totB)
                        scoreTeam1++;
                    else
                        scoreTeam2++;
                }
                scoreRaw = JSON.stringify(sets);
            }
            else {
                scoreTeam1 = parsed.data.scoreTeam1;
                scoreTeam2 = parsed.data.scoreTeam2;
            }
            const winnerIds = scoreTeam1 > scoreTeam2 ? m.team1_ids : m.team2_ids;
            await client.query(`UPDATE ${qs}.quick_play_matches SET score_team1=$1,score_team2=$2,winner_ids=$3,status='CONFIRMED',score_raw=$4 WHERE id=$5`, [scoreTeam1, scoreTeam2, winnerIds, scoreRaw, req.params.matchId]);
            // Rebuild Finals + 3rd-place from current semi results whenever a semi is scored/re-scored
            if (m.is_playoff && m.round_number === 1) {
                const semisRes = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=1 ORDER BY created_at`, [m.session_id]);
                const semis = semisRes.rows;
                // Helper: given a semi row, return the loser team ids
                const semiLoser = (sf) => {
                    const w = sf.winner_ids ?? [];
                    if (w.length === 0)
                        return [];
                    const t1 = sf.team1_ids ?? [];
                    const wSet = new Set(w);
                    return t1.length > 0 && t1.every((id) => wSet.has(id))
                        ? (sf.team2_ids ?? [])
                        : (sf.team1_ids ?? []);
                };
                // ── Finals ──────────────────────────────────────────────────────────
                const finalsRes = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=2 LIMIT 1`, [m.session_id]);
                if (finalsRes.rows.length > 0) {
                    const finals = finalsRes.rows[0];
                    if (finals.status !== 'CONFIRMED') {
                        // Players in semis — any finals team NOT in semis is a seeded bye
                        const semiPlayerSet = new Set(semis.flatMap((sf) => [...(sf.team1_ids ?? []), ...(sf.team2_ids ?? [])]));
                        const origT1 = finals.team1_ids ?? [];
                        const origT2 = finals.team2_ids ?? [];
                        const t1IsBye = origT1.length > 0 && origT1.every((id) => !semiPlayerSet.has(id));
                        let newT1;
                        let newT2;
                        if (t1IsBye) {
                            // 3-player bracket: preserve bye in t1, semi[0] winner goes to t2
                            newT1 = origT1;
                            newT2 = semis[0]?.winner_ids ?? [];
                        }
                        else {
                            // 4-player bracket: semi[0] winner → t1, semi[1] winner → t2
                            newT1 = semis[0]?.winner_ids ?? [];
                            newT2 = semis[1]?.winner_ids ?? [];
                        }
                        const newStatus = newT1.length > 0 && newT2.length > 0 ? 'SCHEDULED' : 'AWAITING_SEMIS';
                        await client.query(`UPDATE ${qs}.quick_play_matches SET team1_ids=$1, team2_ids=$2, status=$3 WHERE id=$4`, [newT1, newT2, newStatus, finals.id]);
                    }
                }
                // ── 3rd-place match (if already created) ────────────────────────────
                const thirdRes = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=3 LIMIT 1`, [m.session_id]);
                if (thirdRes.rows.length > 0) {
                    const third = thirdRes.rows[0];
                    if (third.status !== 'CONFIRMED') {
                        const newT1 = semiLoser(semis[0]);
                        const newT2 = semiLoser(semis[1] ?? {});
                        const newStatus = newT1.length > 0 && newT2.length > 0 ? 'SCHEDULED' : 'AWAITING_SEMIS';
                        await client.query(`UPDATE ${qs}.quick_play_matches SET team1_ids=$1, team2_ids=$2, status=$3 WHERE id=$4`, [newT1, newT2, newStatus, third.id]);
                    }
                }
            }
            return res.json({ message: "Score submitted." });
        }
        finally {
            client.release();
        }
    });
    // GET /quick-play/:id/standings  — wins + points per player
    app.get("/quick-play/:id/standings", async (req, res) => {
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            const sess = rowToQpSession(sr.rows[0]);
            const mr = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND status='CONFIRMED' AND is_playoff=FALSE`, [req.params.id]);
            const allIds = [
                ...sess.playerIds,
                ...sess.guestNames.map(g => g.id)
            ];
            // Build name map
            let userRows = [];
            if (sess.playerIds.length > 0) {
                const ur = await client.query(`SELECT id, name FROM ${qs}.users WHERE id=ANY($1)`, [sess.playerIds]);
                userRows = ur.rows;
            }
            const nameMap = new Map();
            for (const u of userRows)
                nameMap.set(u.id, u.name);
            for (const g of sess.guestNames)
                nameMap.set(g.id, g.name);
            const pName = (id) => nameMap.get(id) ?? id.slice(-4);
            if (sess.format !== "SINGLES" && sess.rrType === "SET" && Array.isArray(sess.teams) && sess.teams.length > 0) {
                // Team-based standings
                const teamKey = (t) => [...t].sort().join("|");
                const teamStats = new Map();
                for (const team of sess.teams) {
                    teamStats.set(teamKey(team), { team, wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0 });
                }
                for (const row of mr.rows) {
                    const t1 = row.team1_ids ?? [];
                    const t2 = row.team2_ids ?? [];
                    const s1 = row.score_team1 ?? 0;
                    const s2 = row.score_team2 ?? 0;
                    const winners = row.winner_ids ?? [];
                    const k1 = teamKey(t1);
                    const k2 = teamKey(t2);
                    const st1 = teamStats.get(k1);
                    if (st1) {
                        st1.pointsFor += s1;
                        st1.pointsAgainst += s2;
                        if (winners.some(w => t1.includes(w)))
                            st1.wins++;
                        else
                            st1.losses++;
                    }
                    const st2 = teamStats.get(k2);
                    if (st2) {
                        st2.pointsFor += s2;
                        st2.pointsAgainst += s1;
                        if (winners.some(w => t2.includes(w)))
                            st2.wins++;
                        else
                            st2.losses++;
                    }
                }
                const standings = [...teamStats.values()]
                    .map(s => ({
                    playerId: s.team.join("|"),
                    teamIds: s.team,
                    playerName: s.team.map(pName).join(" & "),
                    wins: s.wins,
                    losses: s.losses,
                    pointsFor: s.pointsFor,
                    pointsAgainst: s.pointsAgainst
                }))
                    .sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor);
                return res.json({ standings });
            }
            // Individual standings (SWITCH / SINGLES)
            const stats = new Map();
            for (const pid of allIds)
                stats.set(pid, { wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0 });
            for (const row of mr.rows) {
                const t1 = row.team1_ids;
                const t2 = row.team2_ids;
                const s1 = row.score_team1 ?? 0;
                const s2 = row.score_team2 ?? 0;
                const winners = row.winner_ids ?? [];
                for (const pid of t1) {
                    const st = stats.get(pid);
                    if (!st)
                        continue;
                    st.pointsFor += s1;
                    st.pointsAgainst += s2;
                    if (winners.includes(pid))
                        st.wins++;
                    else
                        st.losses++;
                }
                for (const pid of t2) {
                    const st = stats.get(pid);
                    if (!st)
                        continue;
                    st.pointsFor += s2;
                    st.pointsAgainst += s1;
                    if (winners.includes(pid))
                        st.wins++;
                    else
                        st.losses++;
                }
            }
            const standings = [...stats.entries()]
                .map(([pid, st]) => ({ playerId: pid, playerName: pName(pid), ...st }))
                .sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor);
            return res.json({ standings });
        }
        finally {
            client.release();
        }
    });
    // POST /quick-play/:id/playoffs  — generate top-4 playoff bracket
    app.post("/quick-play/:id/playoffs", async (req, res) => {
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            const sess = rowToQpSession(sr.rows[0]);
            const mr = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND status='CONFIRMED' AND is_playoff=FALSE`, [req.params.id]);
            const allIds = [
                ...sess.playerIds,
                ...sess.guestNames.map(g => g.id)
            ];
            const stats = new Map();
            for (const pid of allIds)
                stats.set(pid, { wins: 0, pointsFor: 0 });
            for (const row of mr.rows) {
                const t1 = row.team1_ids;
                const t2 = row.team2_ids;
                const s1 = row.score_team1 ?? 0;
                const s2 = row.score_team2 ?? 0;
                const winners = row.winner_ids ?? [];
                for (const pid of [...t1]) {
                    const st = stats.get(pid);
                    if (st) {
                        st.pointsFor += s1;
                        if (winners.includes(pid))
                            st.wins++;
                    }
                }
                for (const pid of [...t2]) {
                    const st = stats.get(pid);
                    if (st) {
                        st.pointsFor += s2;
                        if (winners.includes(pid))
                            st.wins++;
                    }
                }
            }
            const sorted = [...stats.entries()]
                .sort((a, b) => b[1].wins - a[1].wins || b[1].pointsFor - a[1].pointsFor)
                .map(([id]) => id);
            const courts = sess.courtLabels.length > 0 ? sess.courtLabels : ["Court 1"];
            const semis = [];
            let finalsTeam1 = [];
            let finalsTeam2 = [];
            if (sess.format !== "SINGLES" && sess.rrType === "SET" && Array.isArray(sess.teams) && sess.teams.length > 0) {
                // Team-based playoffs: rank SET teams
                const teamKey = (t) => [...t].sort().join("|");
                const teamStats = new Map();
                for (const team of sess.teams) {
                    teamStats.set(teamKey(team), { team, wins: 0, pointsFor: 0 });
                }
                for (const row of mr.rows) {
                    const t1 = row.team1_ids ?? [];
                    const t2 = row.team2_ids ?? [];
                    const s1 = row.score_team1 ?? 0;
                    const s2 = row.score_team2 ?? 0;
                    const winners = row.winner_ids ?? [];
                    const k1 = teamKey(t1);
                    const k2 = teamKey(t2);
                    const st1 = teamStats.get(k1);
                    if (st1) {
                        st1.pointsFor += s1;
                        if (winners.some(w => t1.includes(w)))
                            st1.wins++;
                    }
                    const st2 = teamStats.get(k2);
                    if (st2) {
                        st2.pointsFor += s2;
                        if (winners.some(w => t2.includes(w)))
                            st2.wins++;
                    }
                }
                const sortedTeams = [...teamStats.values()]
                    .sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor)
                    .map(t => t.team);
                const top4 = sortedTeams.slice(0, 4);
                if (top4.length < 2)
                    return res.status(400).json({ message: "Not enough teams for playoffs." });
                await client.query(`DELETE FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE`, [req.params.id]);
                if (top4.length >= 4) {
                    semis.push({ t1: top4[0], t2: top4[3] });
                    semis.push({ t1: top4[1], t2: top4[2] });
                }
                else if (top4.length === 3) {
                    semis.push({ t1: top4[1], t2: top4[2] });
                    finalsTeam1 = top4[0];
                }
                else {
                    finalsTeam1 = top4[0];
                    finalsTeam2 = top4[1];
                }
            }
            else {
                // Individual player playoffs (SWITCH / SINGLES)
                const top4 = sorted.slice(0, 4);
                if (top4.length < 2)
                    return res.status(400).json({ message: "Not enough confirmed players for playoffs." });
                await client.query(`DELETE FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE`, [req.params.id]);
                if (top4.length >= 4) {
                    semis.push({ t1: [top4[0]], t2: [top4[3]] });
                    semis.push({ t1: [top4[1]], t2: [top4[2]] });
                }
                else if (top4.length === 3) {
                    semis.push({ t1: [top4[1]], t2: [top4[2]] });
                    finalsTeam1 = [top4[0]];
                }
                else {
                    finalsTeam1 = [top4[0]];
                    finalsTeam2 = [top4[1]];
                }
            }
            const inserted = [];
            for (let i = 0; i < semis.length; i++) {
                const sf = semis[i];
                const mid = `qpm_${nanoid(8)}`;
                await client.query(`INSERT INTO ${qs}.quick_play_matches (id,session_id,round_number,court_label,team1_ids,team2_ids,is_playoff)
           VALUES ($1,$2,1,$3,$4,$5,TRUE)`, [mid, req.params.id, courts[i % courts.length], sf.t1, sf.t2]);
                inserted.push({ id: mid, round: 1, court: courts[i % courts.length] });
            }
            // Create finals match (with known teams if 2-player, placeholder otherwise)
            const fid = `qpm_${nanoid(8)}`;
            const finalsStatus = finalsTeam1.length > 0 && finalsTeam2.length > 0 ? 'SCHEDULED' : 'AWAITING_SEMIS';
            await client.query(`INSERT INTO ${qs}.quick_play_matches (id,session_id,round_number,court_label,team1_ids,team2_ids,status,is_playoff)
         VALUES ($1,$2,2,$3,$4,$5,$6,TRUE)`, [fid, req.params.id, courts[0], finalsTeam1, finalsTeam2, finalsStatus]);
            await client.query(`UPDATE ${qs}.quick_play_sessions SET status='PLAYOFFS' WHERE id=$1`, [req.params.id]);
            return res.json({ message: "Playoffs created.", semifinals: inserted });
        }
        finally {
            client.release();
        }
    });
    // POST /quick-play/:id/third-place  — create 3rd place match from semi losers
    app.post("/quick-play/:id/third-place", async (req, res) => {
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Not found." });
            const sess = rowToQpSession(sr.rows[0]);
            // Get semi-finals
            const semisRes = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=1 ORDER BY created_at`, [req.params.id]);
            if (semisRes.rows.length < 2) {
                return res.status(400).json({ message: "Need at least 2 semi-finals." });
            }
            if (!semisRes.rows.every((sf) => sf.status === "CONFIRMED")) {
                return res.status(400).json({ message: "Both semi-finals must be completed first." });
            }
            // Check not already created
            const existing = await client.query(`SELECT id FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=3 LIMIT 1`, [req.params.id]);
            if (existing.rows.length > 0)
                return res.status(409).json({ message: "3rd place match already exists." });
            // Collect losers (players not in winner_ids) from each semi
            const loserTeams = [];
            for (const sf of semisRes.rows) {
                const winners = sf.winner_ids ?? [];
                const t1 = sf.team1_ids ?? [];
                const t2 = sf.team2_ids ?? [];
                const loserTeam = winners.length && t1.every((id) => winners.includes(id)) ? t2 : t1;
                loserTeams.push(loserTeam);
            }
            const courts = sess.courtLabels.length > 0 ? sess.courtLabels : ["Court 1"];
            const mid = `qpm_${nanoid(8)}`;
            await client.query(`INSERT INTO ${qs}.quick_play_matches (id,session_id,round_number,court_label,team1_ids,team2_ids,status,is_playoff)
         VALUES ($1,$2,3,$3,$4,$5,'SCHEDULED',TRUE)`, [mid, req.params.id, courts[courts.length > 1 ? 1 : 0], loserTeams[0], loserTeams[1]]);
            return res.json({ message: "3rd place match created.", matchId: mid });
        }
        finally {
            client.release();
        }
    });
    // POST /quick-play/:id/declare-winner  — finalize, record placements, lock session
    app.post("/quick-play/:id/declare-winner", async (req, res) => {
        const client = await pool.connect();
        try {
            // Finals must be confirmed
            const finalsRes = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=2 AND status='CONFIRMED' LIMIT 1`, [req.params.id]);
            if (!finalsRes.rows.length) {
                return res.status(400).json({ message: "Finals must be completed before declaring the winner." });
            }
            const finals = finalsRes.rows[0];
            const gold = finals.winner_ids ?? [];
            const silver = [...(finals.team1_ids ?? []), ...(finals.team2_ids ?? [])].filter((id) => !gold.includes(id));
            // Bronze from 3rd place match (optional)
            let bronze = [];
            const thirdRes = await client.query(`SELECT * FROM ${qs}.quick_play_matches WHERE session_id=$1 AND is_playoff=TRUE AND round_number=3 AND status='CONFIRMED' LIMIT 1`, [req.params.id]);
            if (thirdRes.rows.length > 0) {
                bronze = thirdRes.rows[0].winner_ids ?? [];
            }
            const placements = [
                { position: 1, label: "Gold", playerIds: gold },
                { position: 2, label: "Silver", playerIds: silver },
                ...(bronze.length > 0 ? [{ position: 3, label: "Bronze", playerIds: bronze }] : [])
            ];
            await client.query(`UPDATE ${qs}.quick_play_sessions SET status='COMPLETED', placements=$1 WHERE id=$2`, [JSON.stringify(placements), req.params.id]);
            return res.json({ message: "Winner declared. Session completed.", placements });
        }
        finally {
            client.release();
        }
    });
    // PATCH /quick-play/:id/close  — fallback close without placements
    app.patch("/quick-play/:id/close", async (req, res) => {
        const client = await pool.connect();
        try {
            await client.query(`UPDATE ${qs}.quick_play_sessions SET status='COMPLETED' WHERE id=$1`, [req.params.id]);
            return res.json({ message: "Session closed." });
        }
        finally {
            client.release();
        }
    });
    // DELETE /quick-play/:id  — organizer deletes entire session
    app.delete("/quick-play/:id", async (req, res) => {
        const { organizerId } = req.body;
        const client = await pool.connect();
        try {
            const sr = await client.query(`SELECT * FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            if (!sr.rows.length)
                return res.status(404).json({ message: "Session not found." });
            if (sr.rows[0].created_by !== organizerId)
                return res.status(403).json({ message: "Only the organizer can delete this session." });
            await client.query(`DELETE FROM ${qs}.quick_play_matches WHERE session_id=$1`, [req.params.id]);
            await client.query(`DELETE FROM ${qs}.quick_play_sessions WHERE id=$1`, [req.params.id]);
            return res.json({ message: "Session deleted." });
        }
        finally {
            client.release();
        }
    });
}
