import { Router } from "express";
import Project from "../models/Project.js";
import User from "../models/User.js";
import WorkItem from "../models/WorkItem.js";
import { requireAuth, allowRoles } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);

async function visibleProject(projectId, user) {
  const project = await Project.findById(projectId);
  if (!project) return null;
  if (user.role === "manager" && String(project.managerId) === String(user._id)) return project;
  if (user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id))) return project;
  if (user.role === "member") {
    const assigned = await WorkItem.exists({ projectId, assigneeId: user._id });
    if (assigned) return project;
  }
  return null;
}

router.get("/", async (req, res) => {
  let filter = req.user.role === "manager" ? { managerId: req.user._id }
    : req.user.role === "lead" ? { teamLeadIds: req.user._id } : {};
  let projects = await Project.find(filter).populate("managerId", "name email").populate("teamLeadIds", "name email").sort({ updatedAt: -1 });
  if (req.user.role === "member") {
    const ids = await WorkItem.distinct("projectId", { assigneeId: req.user._id });
    projects = await Project.find({ _id: { $in: ids } }).populate("managerId", "name email").populate("teamLeadIds", "name email");
  }
  res.json({ projects });
});

router.post("/", allowRoles("manager"), async (req, res) => {
  const name = String(req.body.name || "").trim();
  if (name.length < 2) return res.status(400).json({ message: "Project name is required." });
  const project = await Project.create({
    name, description: String(req.body.description || "").trim(),
    managerId: req.user._id, startDate: req.body.startDate || undefined, dueDate: req.body.dueDate || undefined
  });
  res.status(201).json({ project });
});

router.get("/:id", async (req, res) => {
  const project = await visibleProject(req.params.id, req.user);
  if (!project) return res.status(404).json({ message: "Project not found." });
  const [items, members] = await Promise.all([
    WorkItem.find({ projectId: project._id }).populate("assigneeId", "name email role").populate("assignedBy", "name role").sort({ createdAt: 1 }),
    User.find({ $or: [{ _id: project.managerId }, { _id: { $in: project.teamLeadIds } }] }).select("name email role")
  ]);
  res.json({ project, items, members });
});

router.post("/:id/leads", allowRoles("manager"), async (req, res) => {
  const project = await Project.findOne({ _id: req.params.id, managerId: req.user._id });
  if (!project) return res.status(404).json({ message: "Project not found." });
  const lead = await User.findOne({ _id: req.body.userId, role: "lead", managerId: req.user._id });
  if (!lead) return res.status(400).json({ message: "Choose a team lead in your team." });
  if (!project.teamLeadIds.some(id => String(id) === String(lead._id))) project.teamLeadIds.push(lead._id);
  await project.save();
  res.json({ project });
});

router.patch("/:id", allowRoles("manager"), async (req, res) => {
  const project = await Project.findOne({ _id: req.params.id, managerId: req.user._id });
  if (!project) return res.status(404).json({ message: "Project not found." });
  for (const key of ["name", "description", "status", "startDate", "dueDate"]) {
    if (req.body[key] !== undefined) project[key] = req.body[key];
  }
  await project.save();
  res.json({ project });
});

export default router;