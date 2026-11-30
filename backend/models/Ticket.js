import mongoose from "mongoose";

const ticketSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", required: true, index: true },
  workItemId: { type: mongoose.Schema.Types.ObjectId, ref: "WorkItem", default: null, index: true },
  workItemIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "WorkItem" }],
  title: { type: String, required: true, trim: true, maxlength: 140 },
  description: { type: String, required: true, trim: true, maxlength: 3000 },
  priority: { type: String, enum: ["low", "medium", "high", "urgent"], default: "medium", index: true },
  raisedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  employeeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  leadId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
  managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  status: { type: String, enum: ["open", "resolved"], default: "open", index: true },
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  resolvedAt: { type: Date, default: null }
}, { timestamps: true });

ticketSchema.index({ workItemId: 1, status: 1 });
ticketSchema.index({ projectId: 1, employeeIds: 1 });
export default mongoose.model("Ticket", ticketSchema);