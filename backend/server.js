import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import User from "./models/User.js";
import Project from "./models/Project.js";
import WorkItem from "./models/WorkItem.js";
import Ticket from "./models/Ticket.js";
import mongoose from "mongoose";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import cookieParser from "cookie-parser";
import authRoutes from "./routes/auth.js";
import projectRoutes from "./routes/projects.js";
import workRoutes from "./routes/work.js";
import ticketRoutes from "./routes/tickets.js";
import { csrfProtection } from "./middleware/auth.js";

const app = express();
app.set("trust proxy", 1);
const allowedOrigins = (process.env.CLIENT_URL || "").split(",").map(v => v.trim()).filter(Boolean);
if (!allowedOrigins.length) throw new Error("CLIENT_URL must contain at least one trusted frontend origin.");
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    const error = new Error("Request origin is not allowed.");
    error.status = 403;
    callback(error);
  },
  credentials: true
}));
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ message: "A JSON object is required." });
  }
  next();
});
app.use(cookieParser());
app.use(csrfProtection(allowedOrigins));

const writeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false, skip: req => ["GET", "HEAD", "OPTIONS"].includes(req.method), message: { message: "Too many changes from this connection. Try again later." } });
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { message: "Too many sign-in attempts. Try again in 15 minutes." } });
const resetLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false, message: { message: "Too many password reset requests. Try again later." } });
const setupLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { message: "Too many password setup attempts. Try again later." } });
app.use("/api", writeLimiter);
app.use("/api/auth/login", loginLimiter);
app.use("/api/auth/forgot-password", resetLimiter);
app.use("/api/auth/set-password", setupLimiter);
app.use("/api/auth/register", resetLimiter);

app.get("/api/health", async (_req, res) => {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return res.status(503).json({ success: false, service: "project-manager-api" });
    }
    await mongoose.connection.db.admin().ping();
    res.json({ success: true, service: "project-manager-api", database: "connected" });
  } catch {
    res.status(503).json({ success: false, service: "project-manager-api" });
  }
});
app.use("/api/auth", authRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/work", workRoutes);
app.use("/api/tickets", ticketRoutes);
app.use((err, _req, res, _next) => {
  if (err.name === "ValidationError" || err.name === "CastError") return res.status(400).json({ message: "The supplied data is invalid." });
  if (err.code === 11000) return res.status(409).json({ message: "A record with those details already exists." });
  const status = Number(err.status);
  if (status >= 400 && status < 500) return res.status(status).json({ message: err.type === "entity.too.large" ? "Request body is too large." : err.message });
  console.error("Unhandled API error:", err);
  res.status(500).json({ message: "Something went wrong." });
});

const port = Number(process.env.PORT) || 5000;
if (!process.env.MONGODB_URI || !process.env.JWT_SECRET || Buffer.byteLength(process.env.JWT_SECRET) < 32) {
  throw new Error("MONGODB_URI and a JWT_SECRET of at least 32 bytes must be configured.");
}
await mongoose.connect(process.env.MONGODB_URI);
const server = createServer(app);
const io = new Server(server, { cors: { origin: allowedOrigins, credentials: true } });
app.set("io", io);

io.use(async (socket, next) => {
  try {
    if (!allowedOrigins.includes(socket.handshake.headers.origin)) return next(new Error("Request origin is not allowed."));
    const match = socket.handshake.headers.cookie?.match(/(?:^|;\s*)pm_token=([^;]+)/);
    if (!match) return next(new Error("Authentication required."));
    const payload = jwt.verify(decodeURIComponent(match[1]), process.env.JWT_SECRET, { algorithms: ["HS256"], issuer: "project-manager-api", audience: "project-manager-web" });
    const user = await User.findById(payload.sub);
    if (!user || !user.active || payload.ver !== user.tokenVersion) return next(new Error("Account unavailable."));
    socket.data.user = user;
    next();
  } catch { next(new Error("Session expired.")); }
});

io.on("connection", socket => {
  socket.join(`user:${socket.data.user._id}`);
  socket.on("project:join", async projectIds => {
    if (Date.now() - (socket.data.lastProjectJoin || 0) < 250) return;
    socket.data.lastProjectJoin = Date.now();
    const ids = [...new Set((Array.isArray(projectIds) ? projectIds : [projectIds]).map(String))]
      .filter(id => mongoose.isValidObjectId(id))
      .slice(0, 50);
    if (!ids.length) return;

    try {
      const user = socket.data.user;
      const projects = await Project.find({ _id: { $in: ids } }).select("managerId teamLeadIds");
      const memberProjectIds = user.role === "member"
        ? new Set([
          ...(await WorkItem.distinct("projectId", { projectId: { $in: ids }, assigneeId: user._id })),
          ...(await Ticket.distinct("projectId", { projectId: { $in: ids }, $or: [{ raisedBy: user._id }, { employeeId: user._id }, { employeeIds: user._id }] }))
        ].map(String))
        : new Set();

      for (const project of projects) {
        const projectId = String(project._id);
        const isManager = user.role === "manager" && String(project.managerId) === String(user._id);
        const isLead = user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id));
        const isMember = user.role === "member" && memberProjectIds.has(projectId);
        if (isManager || isLead || isMember) socket.join(`project:${projectId}`);
      }
    } catch (error) {
      console.error("Socket project room join failed:", error.message);
    }
  });
});

server.listen(port, () => console.log(`API listening on ${port}`));