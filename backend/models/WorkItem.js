import mongoose from "mongoose";

const workItemSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", required: true, index: true },
  parentId: { type: mongoose.Schema.Types.ObjectId, ref: "WorkItem", default: null, index: true },
  title: { type: String, required: true, trim: true, maxlength: 160 },
  description: { type: String, trim: true, maxlength: 3000, default: "" },
  type: { type: String, enum: ["milestone", "task", "subtask"], default: "task" },
  status: { type: String, enum: ["todo", "in-progress", "review", "done"], default: "todo" },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  ticketReview: { type: Boolean, default: false },
  priority: { type: String, enum: ["low", "medium", "high", "urgent"], default: "medium" },
  assigneeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  dueDate: Date,
  completedAt: Date
}, { timestamps: true });

workItemSchema.index({ projectId: 1, parentId: 1, status: 1 });
export default mongoose.model("WorkItem", workItemSchema);