import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import User from "./models/User.js";
import Project from "./models/Project.js";
import WorkItem from "./models/WorkItem.js";
import mongoose from "mongoose";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import authRoutes from "./routes/auth.js";
import projectRoutes from "./routes/projects.js";
import workRoutes from "./routes/work.js";
import ticketRoutes from "./routes/tickets.js";

const app = express();
app.use(helmet());
app.use(cors({
  origin: (process.env.CLIENT_URL || "").split(",").map(v => v.trim()).filter(Boolean),
  credentials: true
}));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

app.get("/api/health", (_req, res) => res.json({ success: true, service: "project-manager-api" }));
app.use("/api/auth", authRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/work", workRoutes);
app.use("/api/tickets", ticketRoutes);
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || 500).json({ message: err.status ? err.message : "Something went wrong." });
});

const port = Number(process.env.PORT) || 5000;
if (!process.env.MONGODB_URI || !process.env.JWT_SECRET) {
  throw new Error("MONGODB_URI and JWT_SECRET must be configured.");
}
await mongoose.connect(process.env.MONGODB_URI);
const server = createServer(app);
const allowedOrigins = (process.env.CLIENT_URL || "").split(",").map(v => v.trim()).filter(Boolean);
const io = new Server(server, { cors: { origin: allowedOrigins, credentials: true } });
app.set("io", io);

io.use(async (socket, next) => {
  try {
    const match = socket.handshake.headers.cookie?.match(/(?:^|;\\s*)pm_token=([^;]+)/);
    if (!match) return next(new Error("Authentication required."));
    const payload = jwt.verify(decodeURIComponent(match[1]), process.env.JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (!user || !user.active) return next(new Error("Account unavailable."));
    socket.data.user = user;
    next();
  } catch { next(new Error("Session expired.")); }
});

io.on("connection", socket => {
  socket.on("project:join", async projectId => {
    if (!mongoose.isValidObjectId(projectId)) return;
    const user = socket.data.user;
    const project = await Project.findById(projectId).select("managerId teamLeadIds");
    if (!project) return;
    const isManager = user.role === "manager" && String(project.managerId) === String(user._id);
    const isLead = user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id));
    const isMember = user.role === "member" && await WorkItem.exists({ projectId, assigneeId: user._id });
    if (isManager || isLead || isMember) socket.join(`project:${projectId}`);
  });
});

server.listen(port, () => console.log(`API listening on ${port}`));