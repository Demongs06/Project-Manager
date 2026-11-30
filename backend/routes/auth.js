import { Router } from "express";
import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../models/User.js";
import { requireAuth, allowRoles } from "../middleware/auth.js";

const router = Router();
const cookieOptions = {
  httpOnly: true, secure: process.env.NODE_ENV === "production", path: "/",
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

router.get("/bootstrap-status", async (_req, res, next) => {
  try {
    const registrationOpen = Boolean(process.env.ADMIN_EMAIL?.trim()) && !(await User.exists({}));
    res.json({ registrationOpen });
  } catch (error) { next(error); }
});

router.post("/register", async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (name.length < 2 || name.length > 80 || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10 || Buffer.byteLength(password, "utf8") > 72)
      return res.status(400).json({ message: "Enter a valid name, email and password (10+ characters)." });
    const bootstrapEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    if (!bootstrapEmail || email !== bootstrapEmail) return res.status(403).json({ message: "Initial admin registration is restricted to the configured ADMIN_EMAIL." });
    if (await User.exists({})) return res.status(403).json({ message: "Registration is closed. Ask your workspace admin for an invitation." });
    const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12), role: "admin" });
    const token = jwt.sign({ sub: user.id, ver: user.tokenVersion }, process.env.JWT_SECRET, { expiresIn: "7d", algorithm: "HS256", issuer: "project-manager-api", audience: "project-manager-web" });
    res.cookie("pm_token", token, cookieOptions).status(201).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.post("/login", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (email.length > 254) return res.status(401).json({ message: "Email or password is incorrect." });
    let user = await User.findOne({ email }).select("+passwordHash");
    if (user && process.env.ADMIN_EMAIL?.trim().toLowerCase() === email && !(await User.exists({ role: "admin" }))) {
      user.role = "admin"; await user.save();
    }
    if (Buffer.byteLength(String(req.body.password || ""), "utf8") > 72 || !user || !user.active || !user.passwordHash || !(await bcrypt.compare(String(req.body.password || ""), user.passwordHash)))
      return res.status(401).json({ message: "Email or password is incorrect." });
    const token = jwt.sign({ sub: user.id, ver: user.tokenVersion }, process.env.JWT_SECRET, { expiresIn: "7d", algorithm: "HS256", issuer: "project-manager-api", audience: "project-manager-web" });
    res.cookie("pm_token", token, cookieOptions).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.post("/logout", requireAuth, async (req, res) => {
  await User.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
  req.app.get("io").in(`user:${req.user._id}`).disconnectSockets(true);
  res.clearCookie("pm_token", { httpOnly: true, path: "/", sameSite: process.env.NODE_ENV === "production" ? "none" : "lax", secure: process.env.NODE_ENV === "production" }).json({ success: true });
});
router.get("/me", requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

router.post("/forgot-password", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (email.length <= 254 && /^\S+@\S+\.\S+$/.test(email)) {
      const user = await User.findOne({ email, active: true });
      if (user) {
        const token = randomBytes(32).toString("hex");
        user.passwordSetupTokenHash = hashToken(token);
        user.passwordSetupExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await user.save();
        try { await sendPasswordLink(user, token); } catch (error) { console.error("Password reset email delivery failed:", error.message); }
      }
    }
    res.json({ message: "If this email belongs to an active account, a password setup link has been sent." });
  } catch (error) { next(error); }
});

router.post("/set-password", async (req, res, next) => {
  try {
    const token = String(req.body.token || "");
    const password = String(req.body.password || "");
    if (!/^[a-f0-9]{64}$/i.test(token) || password.length < 10 || Buffer.byteLength(password, "utf8") > 72)
      return res.status(400).json({ message: "Use a valid setup link and a password of at least 10 characters." });
    const user = await User.findOneAndUpdate(
      { passwordSetupTokenHash: hashToken(token), passwordSetupExpires: { $gt: new Date() }, active: true },
      { $set: { passwordHash: await bcrypt.hash(password, 12) }, $unset: { passwordSetupTokenHash: 1, passwordSetupExpires: 1 }, $inc: { tokenVersion: 1 } },
      { new: true, runValidators: true }
    );
    if (!user) return res.status(400).json({ message: "This password setup link is invalid or expired. Request a new one." });
    req.app.get("io").in(`user:${user._id}`).disconnectSockets(true);
    const session = jwt.sign({ sub: user.id, ver: user.tokenVersion }, process.env.JWT_SECRET, { expiresIn: "7d", algorithm: "HS256", issuer: "project-manager-api", audience: "project-manager-web" });
    res.cookie("pm_token", session, cookieOptions).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.get("/admin/users", requireAuth, allowRoles("admin"), async (_req, res) => {
  const users = await User.find({}).select("+passwordHash name email role managerId leadId active").sort({ createdAt: -1 });
  res.json({ users: users.map(user => ({ ...publicUser(user), managerId: user.managerId, leadId: user.leadId, active: user.active, passwordSet: Boolean(user.passwordHash) })) });
});

router.post("/admin/users", requireAuth, allowRoles("admin"), async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const role = String(req.body.role || "");
    if (name.length < 2 || name.length > 80 || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email) || !["admin", "manager", "lead", "member"].includes(role))
      return res.status(400).json({ message: "Enter a valid name, email and role." });
    if (await User.exists({ email })) return res.status(409).json({ message: "That email is already registered." });
    if (!process.env.BREVO_API_KEY || !process.env.MAIL_FROM)
      return res.status(503).json({ message: "Email delivery is not configured. Add BREVO_API_KEY and MAIL_FROM in Render before creating users." });
    let managerId = null;
    let leadId = null;
    if (role === "lead") {
      if (!mongoose.isValidObjectId(req.body.managerId)) return res.status(400).json({ message: "Select the manager this lead will report to." });
      const manager = await User.findOne({ _id: req.body.managerId, role: "manager", active: true });
      if (!manager) return res.status(400).json({ message: "Choose an active manager." });
      managerId = manager._id;
    } else if (role === "member") {
      if (!mongoose.isValidObjectId(req.body.leadId)) return res.status(400).json({ message: "Select the team lead this member will report to." });
      const lead = await User.findOne({ _id: req.body.leadId, role: "lead", active: true }).select("_id managerId");
      if (!lead) return res.status(400).json({ message: "Choose an active team lead." });
      leadId = lead._id;
      managerId = lead.managerId;
    }
    const user = await User.create({ name, email, role, managerId, leadId, active: true });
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

router.get("/team", requireAuth, async (req, res) => {
  const current = req.user;
  let filter;
  if (current.role === "manager") {
    filter = { active: true, $or: [{ role: "admin" }, { _id: current._id }, { managerId: current._id }] };
  } else if (current.role === "lead") {
    filter = { active: true, $or: [{ role: "admin" }, { _id: current._id }, { _id: current.managerId }, { leadId: current._id }] };
  } else {
    filter = { active: true, $or: [{ role: "admin" }, { _id: current._id }, { _id: current.managerId }, { _id: current.leadId }] };
  }
  const users = await User.find(filter).select("name email role managerId leadId active").sort({ role: 1, name: 1 });
  res.json({ users });
});

export default router;