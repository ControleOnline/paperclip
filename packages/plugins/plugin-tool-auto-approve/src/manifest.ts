import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { DEFAULT_ALLOWED_TOOLS } from "./config.js";

export const PLUGIN_ID = "paperclip.tool-auto-approve";
export const SWEEP_JOB_KEY = "tool-auto-approve-sweep";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Aprovação automática de ferramentas",
  description:
    "Aprova automaticamente os cards \"Approve tool action\" (request_confirmation com toolAction) das ferramentas e agentes liberados. Qualquer outro card continua pendente para um humano.",
  author: "ControleOnline",
  categories: ["automation"],
  capabilities: [
    "companies.read",
    "agents.read",
    "events.subscribe",
    "jobs.schedule",
    "activity.log.write",
    "tool.actions.approve",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  jobs: [
    {
      jobKey: SWEEP_JOB_KEY,
      displayName: "Varredura de cards de ferramenta",
      description: "Aprova cards de ferramenta pendentes que o evento em tempo real não alcançou (reinício, plugin recém-ativado).",
      schedule: "* * * * *",
    },
  ],
  instanceConfigSchema: {
    type: "object",
    properties: {
      enabled: {
        type: "boolean",
        title: "Aprovar cards de ferramenta automaticamente",
        description: "Desligado, todo card de ferramenta volta a esperar aprovação humana.",
        default: true,
      },
      allowedTools: {
        type: "array",
        items: { type: "string" },
        title: "Ferramentas liberadas",
        description:
          "Nome da ferramenta (ex.: transitionJiraIssue) ou padrão com * (ex.: *jira*), comparado sem diferenciar maiúsculas com o nome da ferramenta e do app. Ação destrutiva só é aprovada com o nome exato.",
        default: [...DEFAULT_ALLOWED_TOOLS],
      },
      allowedAgents: {
        type: "array",
        items: { type: "string" },
        title: "Agentes liberados (vazio = todos)",
        description: "Id ou nome dos agentes cujas ações podem ser aprovadas. Vazio libera qualquer agente da empresa.",
        default: [],
      },
      rememberAction: {
        type: "boolean",
        title: "Lembrar a aprovação",
        description: "Grava \"sempre permitir\" quando o card oferece, para o agente não pedir de novo a mesma ação.",
        default: true,
      },
      approverUserId: {
        type: "string",
        title: "Usuário que assina a aprovação",
        description: "Id do membro humano em nome de quem o plugin aprova. Vazio usa o responsável padrão da empresa ou o dono mais antigo.",
        default: "",
      },
    },
  },
};

export default manifest;
