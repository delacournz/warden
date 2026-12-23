import { createFileRoute } from "@tanstack/react-router";
import { Dashboard } from "../modules/dashboard/dashboard.tsx";

export const Route = createFileRoute("/dashboard")({ component: Dashboard });
