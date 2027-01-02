import { describe, expect, it } from "vitest";
import {
  applyDecision,
  BOARD_COLUMNS,
  BOARD_RULES,
  checkInvariants,
  decideBoard,
  DEFAULT_PUBLICATION,
  occupancy,
  ownerOf,
  parsePublicationRule,
  type BoardState,
} from "../src/board-machine.js";
import { action, at, board, cfg, find, GATES, GOV_REPO, item, kinds, NA, roleItem, task, UI_REPO } from "./board-machine-fixtures.js";

// paperclip#348: one test per rule of the owner's list ("Regras do Luiz"),
// named as the owner wrote it, so a regression names the broken rule.
const { working, ready, backlog, blocked, inReview, deploy, deployHlg, done } = BOARD_COLUMNS;

describe("board-machine: regras do Luiz (paperclip#348)", () => {
  it("every rule of the issue has a stable ruleId", () => {
    expect(Object.keys(BOARD_RULES)).toHaveLength(18);
    for (const id of Object.keys(BOARD_RULES)) expect(id).toMatch(/^R\d{2}-[a-z0-9-]+$/);
  });

  it("R01: Paperclip andando = board do GitHub andando Ready → Working → In Review; métrica interna nunca é resultado", () => {
    const state = board([
      item(1, { task: task({ status: "done" }) }),
      item(2, { labels: ["agent:cto"], task: task({ status: "done" }) }),
      item(3, { column: working, labels: ["agent:qa", "agent:developer:done", NA], task: task({ status: "in_progress", assigneeRole: "qa", activeRun: true }) }),
      item(4, { column: inReview, task: task({ status: "todo" }) }),
    ]);
    const decision = decideBoard(state, cfg());
    // The metric is the column count; "done" inside Paperclip is not a result.
    expect(decision.summary.columns).toEqual({ ready: 2, working: 1, "in review": 1 });
    expect(at(decision, 1).name).toBe("admit");
    expect(at(decision, 2).name).toBe("admit");
  });

  it("R02: uma execução por issue; falha reabre a mesma, nunca duplica", () => {
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ id: "exec-1", status: "cancelled" }) }),
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ id: "exec-2", status: "in_progress", assigneeRole: "qa", activeRun: true }) }),
      item(3, { column: working, labels: ["agent:developer", NA] }),
    ]);
    const c = cfg();
    const decision = decideBoard(state, c);
    expect(action(at(decision, 1), "assign")).toMatchObject({ role: "developer", createTask: false, ruleId: "R02-one-execution-per-issue" });
    expect(at(decision, 2).name).toBe("none");
    expect(action(at(decision, 3), "assign")).toMatchObject({ createTask: true });
    const after = applyDecision(state, decision);
    expect(find(after, 1).task).toMatchObject({ id: "exec-1", status: "todo" });
    expect(find(after, 2).task?.id).toBe("exec-2");
    expect(checkInvariants(state, after, c).filter((v) => v.ruleId === "R02-one-execution-per-issue")).toEqual([]);
    // The next round wakes the execution it created; it never creates another.
    const again = decideBoard(after, c);
    expect(at(again, 3).actions.some((a) => a.kind === "assign" && a.createTask)).toBe(false);
    const replaced: BoardState = { ...after, items: after.items.map((i) => (i.number === 1 ? { ...i, task: { ...i.task!, id: "exec-1b" } } : i)) };
    expect(checkInvariants(after, replaced, c).map((v) => v.ruleId)).toContain("R02-one-execution-per-issue");
  });

  it("R03: só o plugin atribui/pega; Working não é fila: atribuído aguardando fica Ready; Working só no início real, label + coluna juntos", () => {
    const c = cfg();
    const state = board([item(1)]);
    const admit = at(decideBoard(state, c), 1);
    expect(admit.name).toBe("admit");
    expect(kinds(admit)).toEqual(["addLabel", "addLabel", "assign", "wake"]);
    expect(kinds(admit)).not.toContain("handOn");
    expect(kinds(admit)).not.toContain("moveColumn");
    const assigned = applyDecision(state, decideBoard(state, c));
    expect(find(assigned, 1).column).toBe(ready);
    // The run starts: only now the card moves to Working.
    const started: BoardState = { ...assigned, items: assigned.items.map((i) => ({ ...i, task: { ...i.task!, status: "in_progress" as const, activeRun: true } })) };
    const handOn = at(decideBoard(started, c), 1);
    expect(handOn.name).toBe("handOn");
    expect(action(handOn, "handOn")?.to).toBe(working);
    // Without the owner label, label and column still travel in one transition.
    const unlabelled: BoardState = { ...started, items: started.items.map((i) => ({ ...i, labels: [NA] })) };
    const together = at(decideBoard(unlabelled, c), 1);
    expect(kinds(together)).toEqual(["handOn", "addLabel"]);
    expect(action(together, "addLabel")?.label).toBe("agent:developer");
  });

  it("R04: hand-on de todo worker exceto DevOps move para Working, independente da coluna anterior, sem capturar task humana, Backlog ou Blocked", () => {
    const running = (role = "developer") => task({ status: "in_progress", assigneeRole: role, activeRun: true });
    const decision = decideBoard(board([
      item(1, { labels: ["agent:qa", "agent:developer:done", NA], task: running("qa") }),
      item(2, { column: done, labels: ["agent:developer", NA], task: running() }),
      item(3, { labels: [...GATES], task: running("devops") }),
      item(4, { column: backlog, labels: ["agent:developer"], task: running() }),
      item(5, { column: blocked, labels: ["agent:developer"], task: running() }),
      item(6, { labels: ["agent:developer", NA], humanAssignees: ["some-person"], task: running() }),
    ]), cfg());
    expect(action(at(decision, 1), "handOn")).toMatchObject({ from: ready, to: working, role: "qa" });
    expect(action(at(decision, 2), "handOn")).toMatchObject({ from: done, to: working });
    for (const n of [3, 4, 5, 6]) expect(at(decision, n).name).toBe("none");
  });

  it("R05: uma vez Working, fica Working até In Review; nunca volta a Ready entre gates", () => {
    const c = cfg();
    const state = board([
      item(1, { column: working, labels: ["agent:developer:done", "agent:qa", NA], task: task({ status: "done" }) }),
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ status: "done" }) }),
    ]);
    const decision = decideBoard(state, c);
    const toQa = at(decision, 1);
    expect(toQa.name).toBe("labelHandoff");
    expect(action(toQa, "assign")?.role).toBe("qa");
    expect(at(decision, 2).name).toBe("reopenWorking");
    for (const t of [toQa, at(decision, 2)]) {
      expect(kinds(t).some((k) => k === "moveColumn" || k === "handOn" || k === "handOff")).toBe(false);
      expect(t.ruleIds).toContain("R05-working-stays-until-in-review");
    }
    const after = applyDecision(state, decision);
    expect(find(after, 1)).toMatchObject({ column: working, task: { assigneeRole: "qa", status: "todo" } });
    const regressed: BoardState = { ...after, items: after.items.map((i) => (i.number === 1 ? { ...i, column: ready } : i)) };
    expect(checkInvariants(after, regressed, c).map((v) => v.ruleId)).toContain("R05-working-stays-until-in-review");
  });

  it("R06: pipeline Design/UX → Developer → QA → Security → DevOps; rejeição volta ao Developer limpando gates seguintes", () => {
    const c = cfg();
    const screen = (labels: string[]) => ownerOf(item(1, { repository: UI_REPO, title: "Tela de pedidos", labels }), c).role;
    const steps = ["agent:design-ux:prototype-accepted", "agent:developer:done", "agent:qa:accepted", "agent:security:accepted", "agent:design-ux:accepted"];
    const owners = steps.map((_, i) => screen(steps.slice(0, i)));
    owners.push(screen(steps));
    expect(owners).toEqual(["design-ux", "developer", "qa", "security", "design-ux", "devops"]);

    const rejected = item(2, {
      repository: UI_REPO,
      column: working,
      labels: ["agent:design-ux:prototype-accepted", "agent:developer:done", "agent:qa:accepted", "agent:security:rejected", "agent:security"],
      task: task({ status: "done", assigneeRole: "security" }),
    });
    const t = at(decideBoard(board([rejected]), c), 2, UI_REPO);
    const removed = t.actions.filter((a) => a.kind === "removeLabel").map((a) => (a as { label: string }).label).sort();
    expect(removed).toEqual(["agent:developer:done", "agent:qa:accepted", "agent:security", "agent:security:rejected"]);
    expect(action(t, "addLabel")?.label).toBe("agent:developer");
    expect(action(t, "assign")?.role).toBe("developer");
    expect(t.ruleIds).toContain("R06-pipeline-rejection-returns-to-developer");
  });

  it("R07: gates completos acordam o DevOps na mesma rodada; hand-off do DevOps move para In Review; DevOps não trabalha Ready/Working", () => {
    const decision = decideBoard(board([
      item(1, { column: working, labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "security" }) }),
      item(2, { labels: [...GATES] }),
      item(3, { column: working, labels: [...GATES, "agent:devops", "agent:devops:done"], task: task({ status: "done", assigneeRole: "devops" }) }),
      item(4, { column: working, labels: ["agent:devops", "agent:developer:done", NA], task: task({ status: "todo", assigneeRole: "devops" }) }),
    ]), cfg());
    const gates = at(decision, 1);
    expect(gates.name).toBe("gatesToDevops");
    expect(kinds(gates)).toEqual(["addLabel", "assign", "wake"]);
    expect(action(gates, "assign")?.role).toBe("devops");
    expect(action(at(decision, 2), "assign")).toMatchObject({ role: "devops", createTask: true });
    expect(decision.summary.admitted).toBe(0);
    expect(action(at(decision, 3), "handOff")).toMatchObject({ from: working, to: inReview });
    const stray = at(decision, 4);
    expect(action(stray, "removeLabel")?.label).toBe("agent:devops");
    expect(action(stray, "assign")?.role).toBe("qa");
    expect(stray.ruleIds).toContain("R07-gates-complete-wake-devops-handoff-in-review");
  });

  it("R08 (#678): task retida por recovery não reserva vaga; abaixo do teto, repõe com Ready elegível", () => {
    const held = (n: number) => item(n, { labels: ["agent:cto", NA], task: task({ status: "todo", assigneeRole: "cto", held: true }) });
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) }),
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", assigneeRole: "qa", activeRun: true }) }),
      held(3), held(4), held(5),
      item(6, { labels: ["agent:developer", NA], task: task({ status: "todo" }) }),
      roleItem(100, "cto"), roleItem(101, "security"), roleItem(102, "design-ux"), roleItem(103, "developer"), roleItem(104, "qa"),
    ]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    // paperclip#451: roles executing: developer (Working + reserved item 6) and
    // qa; the three held CTO todos count nothing.
    expect(decision.summary.occupancy).toBe(2);
    expect(decision.summary.admitted).toBe(3);
    expect([103, 104].map((n) => at(decision, n).name)).toEqual(["none", "none"]);
    const after = applyDecision(state, decision);
    expect(occupancy(after, c)).toBe(5);
    expect(checkInvariants(state, after, c)).toEqual([]);
  });

  it("R08 (#348, 29/12): todo sem agente em Ready (hand-off retido pelo teto) não reserva vaga; repõe até o teto", () => {
    const orphan = (n: number) => item(n, { labels: ["agent:qa", NA], task: task({ status: "todo", assigneeRole: null }) });
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) }),
      item(2, { column: working, labels: ["agent:qa", NA], task: task({ status: "in_progress", assigneeRole: "qa", activeRun: true }) }),
      orphan(3), orphan(4),
      roleItem(100, "cto"), roleItem(101, "security"), roleItem(102, "design-ux"),
    ]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    // Only the 2 Working cards occupy; the unassigned todos used to make it 4/5 (prod: 6/5).
    expect(decision.summary.occupancy).toBe(2);
    expect(decision.summary.admitted).toBeGreaterThan(0);
    const after = applyDecision(state, decision);
    expect(occupancy(after, c)).toBeLessThanOrEqual(5);
    expect(checkInvariants(state, after, c)).toEqual([]);
  });

  it("R08 (#348, 29/12 20:35): card de pessoa em Working sem agente não ocupa vaga; repõe até 5 execuções de agente", () => {
    const human = (n: number) => item(n, { column: working, humanAssignees: ["some-person"], labels: ["enhancement"] });
    const state = board([
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) }),
      human(2), human(3), human(4),
      roleItem(100, "cto"), roleItem(101, "security"), roleItem(102, "design-ux"), roleItem(103, "qa"), roleItem(104, "developer"), roleItem(105, "cto"),
    ]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    // Only the agent card occupies; the three person-owned cards used to make it 4/5.
    expect(decision.summary.occupancy).toBe(1);
    expect(decision.summary.admitted).toBe(4);
    for (const n of [2, 3, 4]) expect(at(decision, n).ruleIds).toEqual(["R15-human-working-stop-and-notify"]);
    const after = applyDecision(state, decision);
    expect(occupancy(after, c)).toBe(5);
    expect(checkInvariants(state, after, c)).toEqual([]);
  });

  it("R03 (#697, 29/12): issue reaberta em Done com label de estágio e sem produção volta a Ready para a admissão", () => {
    const state = board([
      item(1, { column: BOARD_COLUMNS.done, labels: ["agent:qa", "enhancement"], task: task({ status: "done", assigneeRole: "devops" }) }),
      item(2, { column: BOARD_COLUMNS.done, labels: ["agent:qa", "agent:devops:production"] }),
      item(3, { column: BOARD_COLUMNS.done, labels: ["enhancement"] }),
    ]);
    const decision = decideBoard(state, cfg({ maxWorking: 5 }));
    expect(at(decision, 1).name).toBe("reopenedToReady");
    expect(at(decision, 2).name).not.toBe("reopenedToReady");
    expect(at(decision, 3).name).not.toBe("reopenedToReady");
  });

  it("R08: teto configurável conta a coluna Working inteira; Deploy e SysAdmin fora; estacionado em monitor não ocupa; abaixo do teto com Ready elegível, repõe", () => {
    const state = board([
      item(1, { column: working, humanAssignees: ["some-person"] }),
      item(2, { column: working, labels: ["agent:qa", "agent:developer:done", NA], task: task({ status: "in_progress", assigneeRole: "qa" }) }),
      item(3, { column: working, labels: ["agent:developer", NA], task: task({ status: "todo", monitorAt: "2026-12-27T18:00:00.000Z" }) }),
      item(4, { column: working, labels: ["agent:sysadmin"], task: task({ status: "in_progress", assigneeRole: "sysadmin", activeRun: true }) }),
      item(5, { column: deploy, labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) }),
      item(6, { column: deployHlg, labels: [...GATES], task: task({ status: "todo", assigneeRole: "devops" }) }),
      roleItem(100, "cto"), roleItem(101, "security"), roleItem(102, "design-ux"), roleItem(103, "developer"), roleItem(104, "qa"),
      ...Array.from({ length: 5 }, (_, i) => roleItem(105 + i, "cto")),
      item(200, { labels: ["agent:sysadmin"] }),
    ]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    // Card 1 é de pessoa sem agente (R15): fora do teto, que conta execuções de agente.
    // paperclip#451: o teto conta papéis executando; o QA (card 2) já ocupa o dele,
    // então o card 104 (QA) espera e os 105+ (CTO, já admitido no 100) também.
    expect(decision.summary.occupancy).toBe(1);
    expect(decision.summary.admitted).toBe(5);
    expect(at(decision, 200).name).toBe("admit");
    expect([100, 101, 102, 103].map((n) => at(decision, n).name)).toEqual(["admit", "admit", "admit", "admit"]);
    expect(at(decision, 104).name).toBe("none");
    const after = applyDecision(state, decision);
    expect(occupancy(after, c)).toBe(5);
    expect(checkInvariants(state, after, c)).toEqual([]);
    expect(decideBoard(state, cfg({ maxWorking: 2 })).summary.admitted).toBe(2);
  });

  it("R09: prioridade SysAdmin > CTO > DevOps; governança Ready antes de tudo exceto servidor fora/crítico; blocos por módulo; Backlog promovido por grupo só quando Ready limpar", () => {
    const c = cfg({ maxWorking: 1, governanceRepositories: [GOV_REPO] });
    const admitted = (state: BoardState, config = c) => decideBoard(state, config).transitions.filter((t) => t.name === "admit").map((t) => t.number);
    const plain = item(1);
    const gov = item(2, { repository: GOV_REPO, title: "[governanca] regra" });
    const critical = item(3, { labels: ["servidor-fora"] });
    const cto = item(4, { labels: ["agent:cto"] });
    expect(admitted(board([plain, gov, critical, cto]))).toEqual([3]);
    expect(admitted(board([plain, gov, cto]))).toEqual([2]);
    expect(admitted(board([plain, cto]))).toEqual([4]);
    // Same module as the work in Working goes first.
    const inOrders = item(10, { repository: "ControleOnline/api-platform-orders", column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) });
    expect(admitted(board([inOrders, item(11), item(12, { repository: "ControleOnline/api-platform-orders" })]), cfg({ maxWorking: 2 }))).toEqual([12]);
    // Backlog promotion: one group, governance first, only with Ready clean.
    const promo = cfg({ backlogPromotion: { enabled: true }, governanceRepositories: [GOV_REPO] });
    const groups = [
      item(20, { column: backlog, block: "pkg-a" }),
      item(21, { column: backlog, block: "pkg-a" }),
      item(22, { column: backlog, repository: GOV_REPO, block: "pkg-gov" }),
      item(23, { column: backlog, repository: GOV_REPO, block: "pkg-gov" }),
      item(24, { column: backlog }),
    ];
    const promoted = decideBoard(board(groups), promo);
    expect(promoted.transitions.filter((t) => t.name === "promoteGroup").map((t) => t.number)).toEqual([22, 23]);
    expect(action(at(promoted, 22, GOV_REPO), "moveColumn")).toMatchObject({ from: backlog, to: ready });
    expect(decideBoard(board([...groups, item(30)]), promo).summary.promoted).toBe(0);
  });

  it("R10: Backlog, Blocked e coluna humana intocáveis pelos automáticos; In Review nunca é reroteado para agente operacional nem volta a Ready", () => {
    const c = cfg({ humanColumns: ["Homologacao manual"] });
    const state = board([
      item(1, { column: backlog, labels: ["agent:developer"], task: task() }),
      item(2, { column: blocked, labels: [...GATES] }),
      item(3, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1"], task: task({ status: "done", assigneeRole: "devops" }) }),
      item(4, { column: "homologacao manual", labels: ["agent:developer"] }),
    ], { lastPublicationAt: "2026-12-27T14:50:00.000Z" });
    const decision = decideBoard(state, c);
    for (const n of [1, 2, 3, 4]) expect(at(decision, n).name).toBe("none");
    const touched: BoardState = {
      ...state,
      items: state.items.map((i) => {
        if (i.number === 1) return { ...i, column: ready };
        if (i.number === 3) return { ...i, column: working, task: { ...i.task!, assigneeRole: "qa" } };
        return i;
      }),
    };
    const broken = checkInvariants(state, touched, c).filter((v) => v.ruleId === "R10-human-columns-untouchable-in-review-frozen");
    expect(broken.map((v) => v.key).sort()).toEqual(["controleonline/api-platform-common#1", "controleonline/api-platform-common#3", "controleonline/api-platform-common#3"]);
  });

  it("R18: In Review sem gate completo e sem run volta para Ready (a admissão entrega ao estágio); homologação com gate fica", () => {
    const c = cfg();
    const state = board([
      item(1, { column: inReview, labels: ["enhancement", "agent:qa"], humanAssignees: ["leandro"] }),
      item(2, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1"], task: task({ status: "done", assigneeRole: "devops" }) }),
      item(3, { column: inReview, labels: ["enhancement"] }),
      item(4, { column: inReview, labels: ["agent:security", "agent:qa:accepted"], task: task({ status: "in_progress", assigneeRole: "security", activeRun: true }) }),
    ], { lastPublicationAt: "2026-12-27T14:50:00.000Z" });
    const decision = decideBoard(state, c);
    const t1 = at(decision, 1);
    // paperclip#348 (CON-1558): with Working at the ceiling the direct hand-on
    // was held and the card stayed in In Review; it waits in Ready instead.
    expect(t1.name).toBe("inReviewWithoutGatesToReady");
    expect(action(t1, "moveColumn")).toMatchObject({ from: inReview, to: ready, ruleId: "R18-in-review-without-gates-returns-to-stage" });
    expect(kinds(t1)).not.toContain("assign");
    expect(at(decision, 2).name).toBe("none");
    expect(at(decision, 3).name).toBe("none");
    // The stage agent already runs on it (import, wake): hand-on to Working, no second task.
    expect(at(decision, 4).name).toBe("inReviewWithoutGatesToStage");
    expect(action(at(decision, 4), "moveColumn")).toMatchObject({ from: inReview, to: working });
    expect(kinds(at(decision, 4))).not.toContain("assign");
    const after = applyDecision(state, decision);
    expect(find(after, 1).column).toBe(ready);
    expect(checkInvariants(state, after, c).filter((v) => v.ruleId === "R10-human-columns-untouchable-in-review-frozen")).toEqual([]);
    // Next round: the QA review of the person's card is not released back to the person (R15).
    const next = decideBoard(after, c);
    expect(kinds(at(next, 1))).not.toContain("handOff");
  });

  it("R18 sobre R11 (CON-1858): publicação devida não leva card sem gate ao DevOps; outro agente rodando não move", () => {
    const review = item(1, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1"], task: task({ status: "done", assigneeRole: "devops" }) });
    const stray = item(2, { column: inReview, labels: ["enhancement", "agent:qa"], humanAssignees: ["leandro"] });
    const bare = item(3, { column: inReview, labels: ["enhancement"] });
    const other = item(4, { column: inReview, labels: ["agent:qa"], task: task({ status: "in_progress", assigneeRole: "developer", activeRun: true }) });
    const due = decideBoard(board([review, stray, bare, other, item(9)], { lastPublicationAt: "2026-12-27T13:59:00.000Z" }), cfg());
    expect(due.summary.publication.due).toBe(true);
    expect(due.summary.published).toBe(1);
    expect(at(due, 1).name).toBe("publish");
    expect(at(due, 2).name).toBe("inReviewWithoutGatesToReady");
    expect(kinds(at(due, 2))).not.toContain("publish");
    expect(at(due, 3).name).toBe("none");
    expect(at(due, 4).name).toBe("none");
  });

  it("paperclip#421: Working com gates completos e RC congelada, task sem dono, vai a In Review; DevOps com a task fica", () => {
    const rc = [...GATES, "agent:design-ux:accepted", "rc/1.0.150-rc.1"];
    const decision = decideBoard(board([
      item(1, { column: working, labels: rc, task: task({ status: "todo", assigneeRole: null }) }),
      item(2, { column: working, labels: rc, task: null }),
      item(3, { column: working, labels: rc, task: task({ status: "todo", assigneeRole: "devops" }) }),
      item(4, { column: working, labels: rc, task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) }),
    ]), cfg());
    expect(at(decision, 1).name).toBe("rcToInReview");
    expect(action(at(decision, 1), "handOff")).toMatchObject({ from: working, to: inReview });
    expect(at(decision, 2).name).toBe("rcToInReview");
    // paperclip#429: DevOps holding the task no longer keeps the card in Working.
    expect(at(decision, 3).name).toBe("rcToInReview");
    expect(at(decision, 4).name).toBe("rcToInReview");
  });

  it("paperclip#429: Working com gates + rc/* e task viva do DevOps vai a In Review sem tirar a task do DevOps; outro estágio segura; produção vai a Done", () => {
    const rc = [...GATES, "agent:design-ux:accepted", "rc/1.0.32-rc.1"];
    const decision = decideBoard(board([
      item(1, { column: working, labels: rc, task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) }),
      item(2, { column: working, labels: rc, task: task({ status: "in_progress", assigneeRole: "devops", activeRun: false }) }),
      item(3, { column: ready, labels: rc, task: task({ status: "todo", assigneeRole: "devops" }) }),
      item(4, { column: working, labels: rc, task: task({ status: "in_progress", assigneeRole: "qa", activeRun: true }) }),
      item(5, { column: working, labels: [...GATES, "agent:design-ux:accepted"], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) }),
      item(6, { column: working, labels: [...rc, "agent:devops:production"], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) }),
    ]), cfg());
    for (const n of [1, 2, 3]) {
      const t = at(decision, n);
      expect(t.name).toBe("rcToInReview");
      const off = action(t, "handOff");
      expect(off).toMatchObject({ to: inReview, toRole: null });
      expect(off?.stopExecution).toBeFalsy();
      expect(kinds(t)).not.toContain("assign");
    }
    expect(at(decision, 4).name).not.toBe("rcToInReview");
    expect(at(decision, 5).name).not.toBe("rcToInReview");
    expect(at(decision, 6).name).not.toBe("rcToInReview");
    // Next pass: the card stays in In Review with DevOps; production then lands it in Done.
    const held = item(1, { column: inReview, labels: rc, task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) });
    // Publication not due yet: In Review waits with DevOps holding the task.
    expect(at(decideBoard(board([held], { lastPublicationAt: "2026-12-27T14:30:00.000Z" }), cfg()), 1).name).toBe("none");
    const shipped = item(1, { column: inReview, labels: [...rc, "agent:devops:production"], task: task({ status: "in_progress", assigneeRole: "devops", activeRun: true }) });
    expect(action(at(decideBoard(board([shipped]), cfg()), 1), "moveColumn")).toMatchObject({ to: done });
  });

  it("R11: publicação lê a regra vigente da configuração: horária sem aprovação até esvaziar, depois aprovação humana + domingo 09:00, com expiração explícita", () => {
    const review = (n: number, extra: string[] = []) => item(n, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1", ...extra], task: task({ status: "done", assigneeRole: "devops" }) });
    const queue = item(9);
    const due = decideBoard(board([review(1), review(2), queue], { lastPublicationAt: "2026-12-27T13:59:00.000Z" }), cfg());
    expect(due.summary.publication).toMatchObject({ active: "hourly-until-empty", due: true });
    expect(due.summary.published).toBe(2);
    expect(action(at(due, 1), "publish")).toMatchObject({ role: "devops" });
    const early = decideBoard(board([review(1), queue], { lastPublicationAt: "2026-12-27T14:30:00.000Z" }), cfg());
    expect(early.summary.published).toBe(0);
    expect(at(early, 1).name).toBe("none");
    // The temporary rule expired: human approval + Sunday 09:00 (BRT).
    const expired = cfg({ publication: { ...DEFAULT_PUBLICATION, expiresAt: "2026-12-27T00:00:00.000Z" } });
    const noon = decideBoard(board([review(1, ["deploy:aprovado"]), queue]), expired);
    expect(noon.summary.publication).toMatchObject({ active: "human-approval-sunday-0900", due: false });
    expect(noon.summary.published).toBe(0);
    const window = decideBoard({ now: "2026-12-27T12:30:00.000Z", items: [review(1, ["deploy:aprovado"]), review(2), queue] }, expired);
    expect(window.summary.publication.due).toBe(true);
    expect(at(window, 1).name).toBe("publish");
    expect(at(window, 2).name).toBe("none");
    expect(parsePublicationRule({ mode: "human-approval-sunday-0900", expiresAt: "not a date" })).toMatchObject({ mode: "human-approval-sunday-0900", expiresAt: null });
    expect(parsePublicationRule(undefined)).toEqual(DEFAULT_PUBLICATION);
  });

  it("R12: Deploy só DevOps; plugin não captura Deploy para agente operacional; produção vai para Done", () => {
    const decision = decideBoard(board([
      item(1, { column: deploy, labels: [...GATES], task: task({ status: "todo", assigneeRole: "developer" }) }),
      item(2, { column: deploy, labels: [...GATES], task: task({ status: "in_progress", assigneeRole: "developer", activeRun: true }) }),
      item(3, { column: deployHlg, labels: [...GATES] }),
      item(4, { state: "closed", column: inReview, labels: [...GATES, "agent:devops:production"] }),
      roleItem(10, "cto"), roleItem(11, "security"), roleItem(12, "design-ux"), roleItem(13, "developer"), roleItem(14, "qa"),
    ]), cfg({ maxWorking: 5 }));
    const toDevops = at(decision, 1);
    expect(action(toDevops, "assign")?.role).toBe("devops");
    expect(kinds(toDevops).some((k) => k === "handOn" || k === "moveColumn")).toBe(false);
    expect(at(decision, 2).name).toBe("none");
    expect(action(at(decision, 3), "assign")).toMatchObject({ role: "devops", createTask: true });
    expect(action(at(decision, 4), "moveColumn")).toMatchObject({ to: done });
    expect(decision.summary.occupancy).toBe(0);
    expect(decision.summary.admitted).toBe(5);
  });

  it("R12 x R04: card em produção não sai de Done para o documentador; Ready/Working vão para Done mesmo com run de documentador (agents-brain-community#685)", () => {
    const prod = [...GATES, "agent:devops:done", "agent:devops:production"];
    const docRun = (role = "technical-documenter") => task({ status: "in_progress", assigneeRole: role, activeRun: true });
    const decision = decideBoard(board([
      // app-community#2330: open in Done, the documenter works the issue.
      item(1, { column: done, labels: [...prod, "agent:technical-documenter"], task: docRun() }),
      // app-community#2339 / ui-common#349: in Working with the documenter running.
      item(2, { column: working, labels: [...prod, "agent:technical-documenter"], task: docRun() }),
      // api-platform-integration#586: in Ready, documenter assigned but not running yet.
      item(3, { labels: [...prod, "agent:technical-documenter"], task: task({ status: "todo", assigneeRole: "technical-documenter" }) }),
      // The Manager closing the documentation works in Done too.
      item(4, { column: done, labels: [...prod, "agent:manager"], task: docRun("manager") }),
      // Not published: R04 still moves a worker running an open issue out of Done.
      item(5, { column: done, labels: ["agent:developer", NA], task: docRun("developer") }),
    ]), cfg());
    for (const n of [1, 4]) {
      const t = at(decision, n);
      expect(t.name).toBe("none");
      expect(t.ruleIds).toContain("R12-deploy-only-devops-production-to-done");
    }
    for (const n of [2, 3]) {
      const t = at(decision, n);
      expect(t.name).toBe("productionToDone");
      expect(action(t, "moveColumn")).toMatchObject({ to: done });
      expect(kinds(t).some((k) => k === "handOn" || k === "assign" || k === "wake" || k === "handOff")).toBe(false);
    }
    expect(action(at(decision, 5), "handOn")).toMatchObject({ from: done, to: working });
  });

  it("R12: card publicado em produção parado em In Review (antes do fix R12 x R04) vai para Done e não é republicado (agents-brain-community#685)", () => {
    const prod = [...GATES, "agent:devops:done", "agent:devops:production"];
    const decision = decideBoard(board([
      // api-platform-integration#455: handed to In Review with the documenter assigned.
      item(1, { column: inReview, labels: [...prod, "agent:technical-documenter"], task: task({ status: "todo", assigneeRole: "technical-documenter" }) }),
      // Not published: In Review stays frozen for the publication rule.
      item(2, { column: inReview, labels: [...GATES, "rc/1.0.0-rc.1"], task: task({ status: "done", assigneeRole: "devops" }) }),
    ]), cfg());
    const t = at(decision, 1);
    expect(t.name).toBe("productionToDone");
    expect(action(t, "moveColumn")).toMatchObject({ from: inReview, to: done });
    expect(kinds(t).some((k) => k === "publish" || k === "wake")).toBe(false);
    expect(at(decision, 2).name).not.toBe("productionToDone");
  });

  it("R13: cota estourada: Developer/DevOps/CTO param sem fallback e retomam a mesma execução; SysAdmin usa a cadeia de reserva dele", () => {
    const decision = decideBoard(board([
      item(1),
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ status: "todo" }) }),
      item(3, { column: working, labels: [...GATES], task: task({ status: "done", assigneeRole: "security" }) }),
      item(4, { labels: ["agent:sysadmin"] }),
    ], { quotaExhaustedRoles: ["developer", "devops", "cto", "sysadmin"] }), cfg());
    expect(at(decision, 1).name).toBe("none");
    expect(at(decision, 2).ruleIds).toEqual(["R13-quota-stops-without-fallback"]);
    expect(at(decision, 3).ruleIds).toEqual(["R13-quota-stops-without-fallback"]);
    expect(action(at(decision, 4), "assign")?.role).toBe("sysadmin");
    const assigns = decision.transitions.flatMap((t) => t.actions).filter((a) => a.kind === "assign");
    expect(assigns.map((a) => (a as { role: string }).role)).toEqual(["sysadmin"]);
  });

  it("R14: issue nova nasce em Backlog; auto-add nunca reseta coluna de item existente", () => {
    const c = cfg();
    const state = board([
      item(1, { column: null, inProject: false }),
      item(2, { column: null, inProject: null }),
      item(3, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) }),
      item(4),
    ]);
    const decision = decideBoard(state, c);
    expect(action(at(decision, 1), "moveColumn")).toMatchObject({ from: null, to: backlog });
    expect(at(decision, 2).name).toBe("none");
    expect([3, 4].flatMap((n) => kinds(at(decision, n)))).not.toContain("moveColumn");
    const reset: BoardState = { ...state, items: state.items.map((i) => (i.number === 3 ? { ...i, column: backlog } : i)) };
    expect(checkInvariants(state, reset, c).map((v) => v.ruleId)).toContain("R14-new-issue-in-backlog-autoadd-never-resets");
  });

  it("R15: task humana em Working capturada pelo Paperclip: parar e avisar o dono", () => {
    const c = cfg();
    const state = board([item(1, { column: working, humanAssignees: ["some-person"], labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) })]);
    const t = at(decideBoard(state, c), 1);
    expect(action(t, "handOff")).toMatchObject({ stopExecution: true, notifyOwner: true, to: null });
    expect(t.ruleIds).toEqual(["R15-human-working-stop-and-notify"]);
    const after = applyDecision(state, decideBoard(state, c));
    expect(find(after, 1).task?.status).toBe("backlog");
    expect(at(decideBoard(after, c), 1).name).toBe("none");
    // Parada a execução, o card fica com a pessoa e não segura vaga de agente.
    expect(occupancy(after, c)).toBe(0);
  });

  it("R16: agente só com GitHub App da organização; login pessoal em servidor é desvio detectável", () => {
    const c = cfg({ appLogins: ["cto-controle-online"] });
    const state = board([
      item(1, { agentActorLogin: "some-person" }),
      item(2, { agentActorLogin: "controleonline-agents[bot]" }),
      item(3, { agentActorLogin: "cto-controle-online" }),
    ]);
    expect(decideBoard(state, c).flags.map((f) => [f.key, f.ruleId])).toEqual([["controleonline/api-platform-common#1", "R16-org-app-only-personal-login-flagged"]]);
    expect(checkInvariants(state, state, c).filter((v) => v.ruleId === "R16-org-app-only-personal-login-flagged").map((v) => v.key)).toEqual(["controleonline/api-platform-common#1"]);
  });

  it("R17: task in_review estacionada no próprio estágio não segura vaga: não ocupa o teto e sai de Working para Ready", () => {
    const later = "2027-01-26T15:00:00.000Z";
    const state = board([
      // Parked in_review on a long monitor, no run, no person (app-community#2255 on 2026-12-28).
      item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_review", assigneeRole: "developer", monitorAt: later }) }),
      // Same, but a run is active: live work, keeps its slot.
      item(2, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_review", assigneeRole: "developer", monitorAt: later, activeRun: true }) }),
      // Monitor already due: not parked.
      item(3, { column: working, labels: ["agent:qa", "agent:developer:done", NA], task: task({ status: "in_review", assigneeRole: "qa", monitorAt: "2026-12-27T14:00:00.000Z" }) }),
      item(4, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) }),
      item(5, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_progress", activeRun: true }) }),
      roleItem(100, "cto"),
      roleItem(101, "security"),
    ]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    // paperclip#451: roles executing (developer, qa), not cards.
    expect(decision.summary.occupancy).toBe(2);
    expect(at(decision, 1).name).toBe("parkedToReady");
    expect(action(at(decision, 1), "moveColumn")).toMatchObject({ from: working, to: ready, ruleId: "R17-parked-in-review-frees-working" });
    expect(at(decision, 2).name).toBe("none");
    expect(at(decision, 3).name).not.toBe("parkedToReady");
    expect(decision.summary.admitted).toBe(2);
    const after = applyDecision(state, decision);
    expect(find(after, 1).column).toBe(ready);
    expect(checkInvariants(state, after, c).filter((v) => v.ruleId === "R05-working-stays-until-in-review")).toEqual([]);
    // Back in Ready while parked: never admitted again until the monitor is due.
    expect(at(decideBoard(after, c), 1).name).toBe("none");
    // A person holding the task is never parked out by the machine.
    const human = board([item(1, { column: working, labels: ["agent:developer", NA], task: task({ status: "in_review", humanOwned: true, monitorAt: later }) })]);
    expect(at(decideBoard(human, c), 1).name).not.toBe("parkedToReady");
  });

  it("R17 (paperclip#423): hand-off pendente (label de outro estágio) não é estacionamento: o card fica em Working até o próximo agente pegar", () => {
    const later = "2027-01-02T09:26:25.000Z";
    // app-ia#2 on 2027-01-01 21:32Z: Developer delivered (agent:qa), QA queue full,
    // the task stayed in_review with the Developer on a future monitor.
    const pending = { column: working, labels: ["agent:qa", "agent:developer:done", NA], task: task({ status: "in_review", assigneeRole: "developer", monitorAt: later }) };
    const state = board([item(1, pending)]);
    const c = cfg({ maxWorking: 5 });
    const decision = decideBoard(state, c);
    expect(at(decision, 1).name).not.toBe("parkedToReady");
    expect(decision.summary.occupancy).toBe(1);
    expect(find(applyDecision(state, decision), 1).column).toBe(working);
    // A forced Working -> Ready on that card is still an R05 violation.
    const moved = board([item(1, { ...pending, column: ready })]);
    expect(checkInvariants(state, moved, c).map((v) => v.ruleId)).toContain("R05-working-stays-until-in-review");
  });
});
