# Project Manager

A team-first project management application built around a real reporting and delegation hierarchy.

## How work flows

- **Manager** creates projects, creates top-level milestones and assigns them to team leads.
- **Team lead** breaks assigned milestones into tasks and assigns those tasks to members who report to that lead.
- **Team member** breaks their assigned tasks into smaller subtasks and tracks their own progress.
- Subtasks can be nested further. Parent progress is calculated from its children, and project progress rolls up from top-level work.

The API enforces the reporting hierarchy; the UI is not the security boundary. Admin accounts are limited to user administration and do not see project or ticket data.

## Stack

- Frontend: React, Vite, Tailwind CSS, React Router
- API: Node.js, Express 5
- Database: MongoDB Atlas with Mongoose
- Authentication: bcrypt password hashes and signed, HTTP-only session cookies
- Hosting configuration: Netlify (frontend) and Render (API)

## Run locally

1. Create a MongoDB database.
2. Copy `backend/.env.example` to `backend/.env` and set `MONGODB_URI`, a long random `JWT_SECRET`, `ADMIN_EMAIL`, and `CLIENT_URL=http://localhost:5173`. Set `BREVO_API_KEY` and `MAIL_FROM` to enable account setup and password-reset emails.
3. In `backend`, run `npm install` then `npm run dev`.
4. Copy `frontend/.env.example` to `frontend/.env`.
5. In `frontend`, run `npm install` then `npm run dev`.
6. Open the Vite URL. The first registered account is restricted to `ADMIN_EMAIL` and becomes the workspace admin. Registration closes after that first account is created.

## Team setup

1. The admin creates manager accounts from **Admin**.
2. The admin creates team lead accounts and assigns each lead to a manager.
3. The admin creates member accounts and assigns each member to a team lead.
4. A manager creates a project and assigns the first milestone to a lead. That lead is automatically granted access to the project.
5. The lead opens the assigned milestone, creates child tasks and assigns them to their own members.
6. Members create subtasks beneath work assigned to them and update statuses as they work.

Each invited user receives a time-limited password setup link by email and chooses their own password.

## Tickets and live progress

- Employees can raise tickets against work assigned to them.
- Team leads can raise tickets for their own work or work assigned to their direct reports.
- Managers can raise tickets for work in their projects.
- Ticket visibility follows the reporting chain: employee, responsible team lead, and manager.
- A ticket behaves like a subtask: an open ticket is 0% complete and a resolved ticket is 100% complete.
- Each work item divides its 100% equally among its direct subtasks and linked tickets. Its progress is the average completion of those children; if it has none, its own completion value is used.
- Parent and project progress roll up recursively, so adding a linked ticket changes the weight of existing subtasks and resolving it increases the roll-up naturally. Unassigned manager tickets also count as project-level blockers until assigned or resolved. Progress always remains between 0% and 100%.
- Team leads and managers can resolve tickets. The project detail and standalone tickets pages use authenticated Socket.IO rooms to refresh progress and ticket lists live for everyone currently viewing accessible projects.
- Leaf tasks without subtasks or tickets have a base completion slider. When subtasks or tickets exist, their average determines the parent progress.

## Deployment

### Render

Deploy the repository using `render.yaml` or create a Node web service with root directory `backend`, build command `npm install`, and start command `npm start`. Set:

- `MONGODB_URI`: MongoDB Atlas connection string
- `JWT_SECRET`: long random secret
- `CLIENT_URL`: exact Netlify site origin (no trailing slash)
- `ADMIN_EMAIL`: email allowed to create the first admin account
- `BREVO_API_KEY` and `MAIL_FROM`: Brevo API key and verified sender for invitations/password links
- `NODE_ENV=production`

Allow the Render service to reach your Atlas cluster.

### Netlify

Import the repository. `netlify.toml` sets the frontend base directory and build output. Set `VITE_API_URL` to the deployed Render API URL plus `/api`, for example `https://your-api.onrender.com/api`.

After deployment, set the Render `CLIENT_URL` to the exact Netlify origin. Redeploy both services after changing environment variables.

## Important security behavior

- Passwords are stored as bcrypt hashes.
- Session cookies are HTTP-only and secure in production.
- Only the first account can self-register as admin using `ADMIN_EMAIL`; later accounts are created by an admin.
- Managers delegate project work to their own leads.
- Leads can assign tasks only to members who report to them.
- Members can create subtasks only beneath work assigned to them.
- Project access is checked by the API on every protected request.

## Current scope

This implementation includes account setup, role-based team creation, projects, nested work items, editable completion percentages, ticket escalation and resolution, live project updates, and hierarchical progress indicators. Email invitations, password reset, file attachments, comments, audit history, and calendar integrations are not included yet.
