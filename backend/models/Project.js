import mongoose from "mongoose";

const projectSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, trim: true, maxlength: 2000, default: "" },
  managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  teamLeadIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  status: { type: String, enum: ["planning", "active", "on-hold", "completed"], default: "planning" },
  startDate: Date,
  dueDate: Date
}, { timestamps: true });

export default mongoose.model("Project", projectSchema);