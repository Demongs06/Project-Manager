import { Router } from "express";
import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import User from "../models/User.js";
import { requireAuth, allowRoles } from "../middleware/auth.js";

const router = Router();
const cookieOptions = {
  httpOnly: true, secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  maxAge: 7 * 24 * 60 * 60 * 1000
};
const publicUser = user => ({ id: user.id, name: user.name, email: user.email, role: user.role });
const hashToken = value => createHash("sha256").update(value).digest("hex");
async function sendPasswordLink(user, token) {
  if (!process.env.BREVO_API_KEY || !process.env.MAIL_FROM)
    throw Object.assign(new Error("Email delivery is not configured. Add BREVO_API_KEY and MAIL_FROM in Render."), { status: 503 });
  const link = `${(process.env.CLIENT_URL || "").split(",")[0].trim()}/set-password?token=${encodeURIComponent(token)}`;
  const text = `Hello ${user.name},

Your account is ready. Set your password using this secure link (valid for 24 hours):
${link}

If you did not expect this email, you can ignore it.`;
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": process.env.BREVO_API_KEY,
      "accept": "application/json",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      sender: { name: "Project Manager", email: process.env.MAIL_FROM },
      to: [{ email: user.email, name: user.name }],
      subject: "Set up your Project Manager account",
      textContent: text
    }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const details = await response.text();
    console.error("Brevo email API error:", response.status, details);
    throw Object.assign(new Error("Email could not be sent. Check the Brevo API key and verified sender in Render/Brevo."), { status: 502 });
  }
}

router.post("/register", async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (name.length < 2 || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10)
      return res.status(400).json({ message: "Enter a valid name, email and password (10+ characters)." });
    if (await User.exists({})) return res.status(403).json({ message: "Registration is closed. Ask your workspace admin for an invitation." });
    const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12), role: "admin" });
    const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
    res.cookie("pm_token", token, cookieOptions).status(201).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.post("/login", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    let user = await User.findOne({ email }).select("+passwordHash");
    if (user && process.env.ADMIN_EMAIL?.trim().toLowerCase() === email && !(await User.exists({ role: "admin" }))) {
      user.role = "admin"; await user.save();
    }
    if (!user || !user.active || !user.passwordHash || !(await bcrypt.compare(String(req.body.password || ""), user.passwordHash)))
      return res.status(401).json({ message: "Email or password is incorrect." });
    const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
    res.cookie("pm_token", token, cookieOptions).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.post("/logout", (_req, res) => res.clearCookie("pm_token", { httpOnly: true, sameSite: process.env.NODE_ENV === "production" ? "none" : "lax", secure: process.env.NODE_ENV === "production" }).json({ success: true }));
router.get("/me", requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

router.post("/forgot-password", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (/^\S+@\S+\.\S+$/.test(email)) {
      const user = await User.findOne({ email, active: true });
      if (user) {
        const token = randomBytes(32).toString("hex");
        user.passwordSetupTokenHash = hashToken(token);
        user.passwordSetupExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await user.save();
        await sendPasswordLink(user, token);
      }
    }
    res.json({ message: "If this email belongs to an active account, a password setup link has been sent." });
  } catch (error) { next(error); }
});

router.post("/set-password", async (req, res, next) => {
  try {
    const token = String(req.body.token || "");
    const password = String(req.body.password || "");
    if (token.length !== 64 || password.length < 10)
      return res.status(400).json({ message: "Use a valid setup link and a password of at least 10 characters." });
    const user = await User.findOne({
      passwordSetupTokenHash: hashToken(token), passwordSetupExpires: { $gt: new Date() }, active: true
    });
    if (!user) return res.status(400).json({ message: "This password setup link is invalid or expired. Request a new one." });
    user.passwordHash = await bcrypt.hash(password, 12);
    user.passwordSetupTokenHash = undefined;
    user.passwordSetupExpires = undefined;
    await user.save();
    const session = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
    res.cookie("pm_token", session, cookieOptions).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.get("/admin/users", requireAuth, allowRoles("admin"), async (_req, res) => {
  const users = await User.find({}).select("+passwordHash name email role active").sort({ createdAt: -1 });
  res.json({ users: users.map(user => ({ ...publicUser(user), active: user.active, passwordSet: Boolean(user.passwordHash) })) });
});

router.post("/admin/users", requireAuth, allowRoles("admin"), async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const role = String(req.body.role || "");
    if (name.length < 2 || name.length > 80 || !/^\S+@\S+\.\S+$/.test(email) || !["admin", "manager", "lead", "member"].includes(role))
      return res.status(400).json({ message: "Enter a valid name, email and role." });
    if (await User.exists({ email })) return res.status(409).json({ message: "That email is already registered." });
    if (!process.env.BREVO_API_KEY || !process.env.MAIL_FROM)
      return res.status(503).json({ message: "Email delivery is not configured. Add BREVO_API_KEY and MAIL_FROM in Render before creating users." });
    const user = await User.create({ name, email, role, managerId: req.user._id, active: true });
    const token = randomBytes(32).toString("hex");
    user.passwordSetupTokenHash = hashToken(token);
    user.passwordSetupExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await user.save();
    try { await sendPasswordLink(user, token); }
    catch (error) { await User.deleteOne({ _id: user._id }); throw error; }
    res.status(201).json({ user: publicUser(user), message: "User created and password setup email sent." });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: "That email is already registered." });
    next(error);
  }
});

router.post("/team", requireAuth, allowRoles("manager", "lead"), async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const role = req.body.role;
    if (name.length < 2 || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10 || !["lead", "member"].includes(role))
      return res.status(400).json({ message: "Provide a valid name, email, 10+ character password and role." });
    if (req.user.role === "lead" && role !== "member")
      return res.status(403).json({ message: "Team leads can add members only." });
    let leadId = req.user.role === "lead" ? req.user._id : null;
    if (req.user.role === "manager" && role === "member") {
      const lead = await User.findOne({ _id: req.body.leadId, role: "lead", managerId: req.user._id });
      if (!lead) return res.status(400).json({ message: "Choose the team lead this member will report to." });
      leadId = lead._id;
    }
    const user = await User.create({
      name, email, passwordHash: await bcrypt.hash(password, 12), role,
      managerId: req.user.role === "manager" ? req.user._id : req.user.managerId || req.user._id,
      leadId
    });
    res.status(201).json({ user: publicUser(user) });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: "That email is already registered." });
    next(error);
  }
});

router.get("/team", requireAuth, async (req, res) => {
  const filter = req.user.role === "manager"
    ? { $or: [{ _id: req.user._id }, { managerId: req.user._id }] }
    : req.user.role === "lead"
      ? { $or: [{ _id: req.user._id }, { leadId: req.user._id }] }
      : { _id: req.user._id };
  const users = await User.find(filter).select("name email role managerId leadId").sort({ name: 1 });
  res.json({ users });
});

export default router;