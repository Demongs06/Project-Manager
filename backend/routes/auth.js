import { Router } from "express";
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

router.post("/register", async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (name.length < 2 || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10)
      return res.status(400).json({ message: "Enter a valid name, email and password (10+ characters)." });
    if (await User.exists({})) return res.status(403).json({ message: "Registration is closed. Ask your manager for an invitation." });
    const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12), role: "manager" });
    const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
    res.cookie("pm_token", token, cookieOptions).status(201).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.post("/login", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const user = await User.findOne({ email }).select("+passwordHash");
    if (!user || !user.active || !(await bcrypt.compare(String(req.body.password || ""), user.passwordHash)))
      return res.status(401).json({ message: "Email or password is incorrect." });
    const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
    res.cookie("pm_token", token, cookieOptions).json({ user: publicUser(user) });
  } catch (error) { next(error); }
});

router.post("/logout", (_req, res) => res.clearCookie("pm_token", { httpOnly: true, sameSite: process.env.NODE_ENV === "production" ? "none" : "lax", secure: process.env.NODE_ENV === "production" }).json({ success: true }));
router.get("/me", requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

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