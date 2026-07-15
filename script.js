/* ===================================================================
 * CPU EXECUTION VISUALIZER — simulation engine
 * -------------------------------------------------------------------
 * A tiny educational model of a single-cycle-ish CPU running:
 *
 *      LOAD  R0, [x]      ; R0 <- memory[x]
 *      MOV   R1, #5       ; R1 <- 5
 *      ADD   R2, R0, R1   ; R2 <- R0 + R1
 *      STORE [y], R2      ; memory[y] <- R2
 *
 *  i.e.  y = x + 5
 *
 * Design notes
 *  - Simulation logic is kept separate from UI rendering.
 *  - The whole run is pre-expanded into an array of "micro-steps"
 *    (one per pipeline stage). Each micro-step is a pure description
 *    of what to highlight and which register/memory values change.
 *  - The UI is then a pure function of (sequence, stepIndex): we
 *    accumulate all register/memory writes from step 0..stepIndex,
 *    so stepping forward/backward is trivial and always consistent.
 * =================================================================== */

(function () {
    "use strict";

    /* =============================================================
     * MODEL — the program and the live CPU state
     * ============================================================= */

    // The program as structured instructions (authentic ARM Cortex-M / Thumb).
    const PROGRAM = [
        { addr: 0, text: "LDR  R3, =x",       op: "LDR"  },
        { addr: 1, text: "LDR  R0, [R3]",     op: "LDR"  },
        { addr: 2, text: "MOVS R1, #5",       op: "MOVS" },
        { addr: 3, text: "ADDS R2, R0, R1",   op: "ADDS" },
        { addr: 4, text: "STR  R2, [R3, #4]", op: "STR"  }
    ];

    const IMMEDIATE = 5;      // the constant "5" in y = x + 5
    const DEFAULT_X = 10;

    // Data-memory addresses the variables resolve to (shown during LOAD/STORE).
    const ADDR = { x: "0x20000000", y: "0x20000004" };

    // Format a 32-bit value as an address; pass through already-formatted strings.
    function fmtAddr(n) {
        return typeof n === "string"
            ? n
            : "0x" + (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
    }

    // Central state object (as suggested in the brief).
    const cpuState = {
        program: PROGRAM,
        memory: { x: DEFAULT_X, y: null },
        sequence: [],         // expanded micro-steps (built by buildSequence)
        stepIndex: 0,         // pointer into `sequence`
        loaded: false         // has a program been loaded yet?
    };

    /* =============================================================
     * SEQUENCE BUILDER
     * Expands the program into ordered micro-steps. Each step is a
     * plain object the UI knows how to render. Values (x, x+5, ...)
     * are baked in here so bubbles show concrete numbers.
     * ============================================================= */
    function buildSequence(x) {
        const r0 = x;
        const r1 = IMMEDIATE;
        const r2 = x + IMMEDIATE;
        const y = x + IMMEDIATE;
        const r3 = ADDR.x;                        // base pointer: R3 = &x
        const FLASH = 0x08000000;                 // code executes from Flash
        const A = [FLASH, FLASH + 2, FLASH + 4, FLASH + 6, FLASH + 8];
        const next = (i) => A[i] + 2;             // PC after instruction i is fetched
        const off = (i) => "0x" + (i * 2).toString(16).toUpperCase().padStart(2, "0");
        const S = [];

        // Convenience helper to append a micro-step.
        const add = (o) => S.push(o);

        // ---- idle / ready -----------------------------------------
        add({
            inst: -1, stage: "IDLE", pc: FLASH,
            desc: "System ready. This ARM Cortex-M routine computes <b>y = x + 5</b>: it loads <b>x</b> from SRAM, adds 5 in the ALU, then stores the result to <b>y</b>. Press <b>Step &rarr;</b> to walk every Fetch &rarr; Decode &rarr; Execute &rarr; Write-back stage.",
            blocks: [], wires: [], bubbles: [], regs: {}, mem: {}
        });

        // ---- Instruction 0: LDR R3, =x  (load &x from the literal pool) ----
        add({
            inst: 0, stage: "FETCH", pc: A[0],
            desc: "<b>Fetch &mdash; <code>LDR R3, =x</code>:</b> the Program Counter (<b>" + fmtAddr(A[0]) + "</b>) addresses Flash, and the instruction word is read into the Instruction Register (IR). The PC then advances to the next instruction.",
            blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"],
            bubbles: [{ x: 138, y: 367, text: off(0) }], regs: {}, mem: {}
        });
        add({
            inst: 0, stage: "DECODE", pc: next(0), lit: true,
            desc: "<b>Decode:</b> this is a <i>PC-relative literal load</i>. A full 32-bit address will not fit inside one 16-bit instruction, so the assembler placed the constant <b>&x = " + ADDR.x + "</b> in the <b>literal pool</b> (highlighted in Flash). This instruction copies that constant into R3.",
            blocks: ["blk-ir", "blk-decoder", "blk-imm"], wires: ["ir-dec", "dec-imm"],
            immText: ADDR.x, bubbles: [], regs: {}, mem: {}
        });
        add({
            inst: 0, stage: "EXECUTE", pc: next(0), lit: true,
            desc: "<b>Execute:</b> the core reads the literal-pool word and presents the base address <b>" + ADDR.x + "</b> &mdash; the start of variable <b>x</b> in SRAM.",
            blocks: ["blk-imm"], wires: [], immText: ADDR.x,
            bubbles: [{ x: 445, y: 545, text: "=x \u2192 " + ADDR.x, kind: "addr" }], regs: {}, mem: {}
        });
        add({
            inst: 0, stage: "STORE", pc: next(0),
            desc: "<b>Write-back:</b> base register <b>R3 &larr; " + ADDR.x + "</b>. R3 now holds a <i>pointer</i> that the following load and store will dereference.",
            blocks: ["blk-imm", "blk-regfile"], wires: ["imm-wb"], immText: ADDR.x,
            bubbles: [{ x: 472, y: 385, text: ADDR.x, kind: "addr" }], regs: { R3: r3 }, mem: {}
        });

        // ---- Instruction 1: LDR R0, [R3]  (load x from SRAM) --------------
        add({
            inst: 1, stage: "FETCH", pc: A[1],
            desc: "<b>Fetch &mdash; <code>LDR R0, [R3]</code>:</b> the PC (<b>" + fmtAddr(A[1]) + "</b>) fetches the next instruction into the IR; the PC advances.",
            blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"],
            bubbles: [{ x: 138, y: 367, text: off(1) }], regs: {}, mem: {}
        });
        add({
            inst: 1, stage: "DECODE", pc: next(1), memVar: "x",
            desc: "<b>Decode:</b> a <i>register-indirect load</i>. Base register <b>R3 (" + ADDR.x + ")</b> is read from the Register File and sent to the Memory Interface as the access address &mdash; the matching row lights up in Data Memory.",
            blocks: ["blk-ir", "blk-decoder", "blk-regfile", "blk-memif"], wires: ["ir-dec", "dec-reg", "dec-mem"],
            bubbles: [{ x: 560, y: 88, text: "[R3] = " + ADDR.x, kind: "addr" }], regs: {}, mem: {}
        });
        add({
            inst: 1, stage: "EXECUTE", pc: next(1), memVar: "x",
            desc: "<b>Execute:</b> the Memory Interface drives address <b>" + ADDR.x + "</b> onto the bus, and SRAM returns the stored word <b>" + x + "</b> (the value of x).",
            blocks: ["blk-memif", "blk-ram"], wires: ["mem-ram", "ram-mem"],
            bubbles: [{ x: 838, y: 168, text: ADDR.x, kind: "addr" }, { x: 885, y: 408, text: String(x) }], regs: {}, mem: {}
        });
        add({
            inst: 1, stage: "STORE", pc: next(1),
            desc: "<b>Write-back:</b> <b>R0 &larr; " + x + "</b>. Because ARM is a <i>load-store</i> architecture, x must sit in a register before the ALU can operate on it.",
            blocks: ["blk-memif", "blk-regfile"], wires: ["mem-wb"],
            bubbles: [{ x: 660, y: 560, text: String(x) }], regs: { R0: r0 }, mem: {}
        });

        // ---- Instruction 2: MOVS R1, #5  (immediate into R1) -------------
        add({
            inst: 2, stage: "FETCH", pc: A[2],
            desc: "<b>Fetch &mdash; <code>MOVS R1, #5</code>:</b> the PC (<b>" + fmtAddr(A[2]) + "</b>) loads the instruction into the IR; the PC advances.",
            blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"],
            bubbles: [{ x: 138, y: 367, text: off(2) }], regs: {}, mem: {}
        });
        add({
            inst: 2, stage: "DECODE", pc: next(2),
            desc: "<b>Decode:</b> a <i>move-immediate</i>. The 8-bit constant <b>#5</b> is encoded inside the instruction itself, so the Immediate unit extracts it directly &mdash; no memory access is needed.",
            blocks: ["blk-ir", "blk-decoder", "blk-imm"], wires: ["ir-dec", "dec-imm"],
            immText: "#5", bubbles: [], regs: {}, mem: {}
        });
        add({
            inst: 2, stage: "EXECUTE", pc: next(2),
            desc: "<b>Execute:</b> the Immediate unit presents the constant <b>5</b>, ready to be written.",
            blocks: ["blk-imm"], wires: [], immText: "#5",
            bubbles: [{ x: 560, y: 475, text: "#5" }], regs: {}, mem: {}
        });
        add({
            inst: 2, stage: "STORE", pc: next(2),
            desc: "<b>Write-back:</b> <b>R1 &larr; 5</b>. The constant is now in a register, ready for the ALU.",
            blocks: ["blk-imm", "blk-regfile"], wires: ["imm-wb"], immText: "#5",
            bubbles: [{ x: 472, y: 385, text: "5" }], regs: { R1: r1 }, mem: {}
        });

        // ---- Instruction 3: ADDS R2, R0, R1  (x + 5 in the ALU) ----------
        add({
            inst: 3, stage: "FETCH", pc: A[3],
            desc: "<b>Fetch &mdash; <code>ADDS R2, R0, R1</code>:</b> the PC (<b>" + fmtAddr(A[3]) + "</b>) loads the instruction into the IR; the PC advances.",
            blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"],
            bubbles: [{ x: 138, y: 367, text: off(3) }], regs: {}, mem: {}
        });
        add({
            inst: 3, stage: "DECODE", pc: next(3),
            desc: "<b>Decode:</b> a <i>register-register add</i>. Both source operands <b>R0 (" + r0 + ")</b> and <b>R1 (" + r1 + ")</b> are read from the Register File into the ALU's two inputs.",
            blocks: ["blk-ir", "blk-decoder", "blk-regfile"], wires: ["ir-dec", "dec-reg"],
            bubbles: [], regs: {}, mem: {}
        });
        add({
            inst: 3, stage: "EXECUTE", pc: next(3),
            desc: "<b>Execute:</b> the ALU computes <b>" + r0 + " + " + r1 + " = " + r2 + "</b>. The <code>S</code> suffix also updates the N/Z/C/V condition flags.",
            blocks: ["blk-regfile", "blk-alu"], wires: ["reg-alu-a", "reg-alu-b"],
            bubbles: [
                { x: 548, y: 210, text: String(r0) },
                { x: 558, y: 335, text: String(r1) },
                { x: 748, y: 330, text: "= " + r2 }
            ], regs: {}, mem: {}
        });
        add({
            inst: 3, stage: "STORE", pc: next(3),
            desc: "<b>Write-back:</b> <b>R2 &larr; " + r2 + "</b> &mdash; this is the value of x + 5, held in a register.",
            blocks: ["blk-alu", "blk-regfile"], wires: ["alu-wb"],
            bubbles: [{ x: 560, y: 540, text: String(r2) }], regs: { R2: r2 }, mem: {}
        });

        // ---- Instruction 4: STR R2, [R3, #4]  (store result to y) --------
        add({
            inst: 4, stage: "FETCH", pc: A[4],
            desc: "<b>Fetch &mdash; <code>STR R2, [R3, #4]</code>:</b> the PC (<b>" + fmtAddr(A[4]) + "</b>) loads the final instruction into the IR; the PC advances.",
            blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"],
            bubbles: [{ x: 138, y: 367, text: off(4) }], regs: {}, mem: {}
        });
        add({
            inst: 4, stage: "DECODE", pc: next(4), memVar: "y",
            desc: "<b>Decode:</b> a <i>store with offset addressing</i>. The destination is <b>R3 + 4 = " + ADDR.y + "</b> (the address of <b>y</b>), and source register <b>R2</b> is read &mdash; the y row lights up in Data Memory.",
            blocks: ["blk-ir", "blk-decoder", "blk-regfile", "blk-memif"], wires: ["ir-dec", "dec-reg", "dec-mem"],
            bubbles: [{ x: 560, y: 88, text: "[R3,#4] = " + ADDR.y, kind: "addr" }], regs: {}, mem: {}
        });
        add({
            inst: 4, stage: "EXECUTE", pc: next(4), memVar: "y",
            desc: "<b>Execute:</b> the data <b>R2 (" + r2 + ")</b> and destination address <b>" + ADDR.y + "</b> are driven to the Memory Interface.",
            blocks: ["blk-regfile", "blk-memif"], wires: ["reg-mem"],
            bubbles: [{ x: 650, y: 150, text: String(r2) }, { x: 838, y: 168, text: ADDR.y, kind: "addr" }], regs: {}, mem: {}
        });
        add({
            inst: 4, stage: "STORE", pc: next(4), memVar: "y",
            desc: "<b>Store:</b> <b>" + r2 + "</b> is written to SRAM at <b>" + ADDR.y + "</b>, so <b>y = " + y + "</b>. A store commits straight to memory &mdash; there is no register write-back.",
            blocks: ["blk-memif", "blk-ram"], wires: ["mem-ram"],
            bubbles: [{ x: 838, y: 168, text: ADDR.y, kind: "addr" }, { x: 885, y: 272, text: String(r2) }], regs: {}, mem: { y: y }
        });

        // ---- done -------------------------------------------------
        add({
            inst: -1, stage: "DONE", pc: next(4),
            desc: "<b>Program complete.</b> <code>y = x + 5</code> &rarr; " + x + " + 5 = <b>" + y + "</b>, now stored in SRAM at " + ADDR.y + ". R3 held the base pointer, R0 loaded x, the ALU added 5, and STR wrote the result back to memory.",
            blocks: [], wires: [], bubbles: [], regs: {}, mem: {}
        });

        return S;
    }

    /* =============================================================
     * STATE DERIVATION
     * Accumulate every register/memory write from step 0..idx so the
     * displayed state is always a pure function of stepIndex.
     * Returns the regs/mem AND the set of keys written *at* idx so the
     * UI can flash them.
     * ============================================================= */
    function deriveState(idx) {
        const regs = { R0: 0, R1: 0, R2: 0, R3: 0 };
        const mem = { x: cpuState.memory.x, y: null };
        for (let i = 0; i <= idx; i++) {
            Object.assign(regs, cpuState.sequence[i].regs);
            Object.assign(mem, cpuState.sequence[i].mem);
        }
        const justChanged = {
            regs: Object.keys(cpuState.sequence[idx].regs),
            mem: Object.keys(cpuState.sequence[idx].mem)
        };
        return { regs, mem, justChanged };
    }

    /* =============================================================
     * DOM CACHE
     * ============================================================= */
    const el = {};
    function cacheDom() {
        const ids = [
            "input-x",
            "btn-load", "btn-step", "btn-reset",
            "diagram-wrap", "diagram", "bubbles",
            "prog-list", "ram-list", "reg-list",
            "blk-pc-val", "blk-ir-val", "blk-imm-val", "blk-alu-val",
            "blk-regs", "blk-ram-mini", "pc-badge-val",
            "status-desc", "progress-fill", "meta-cycle", "meta-total",
            "chip-x", "chip-y"
        ];
        ids.forEach((id) => { el[id] = document.getElementById(id); });
        el.stageChips = Array.from(document.querySelectorAll(".stage-chip"));
        el.zones = Array.from(document.querySelectorAll(".zone"));
        el.wires = {};
        document.querySelectorAll(".wire").forEach((w) => {
            el.wires[w.id.replace("wire-", "")] = w;
        });
        el.blocks = {};
        document.querySelectorAll(".cpu-block").forEach((b) => {
            el.blocks[b.id] = b;
        });
    }

    /* =============================================================
     * UI HELPERS (pure presentation)
     * ============================================================= */

    // Highlight exactly the listed blocks; clear the rest.
    function highlightBlocks(ids) {
        for (const key in el.blocks) {
            el.blocks[key].classList.toggle("active", ids.includes(key));
        }
    }

    // Highlight exactly the listed wires; clear the rest.
    function highlightWires(ids) {
        for (const key in el.wires) {
            el.wires[key].classList.toggle("active", ids.includes(key));
        }
    }

    // Render the floating value bubbles for this step.
    function renderBubbles(bubbles) {
        el["bubbles"].innerHTML = "";
        bubbles.forEach((b) => {
            const node = document.createElement("div");
            node.className = "bubble" + (b.kind === "addr" ? " addr" : "");
            node.style.left = b.x + "px";
            node.style.top = b.y + "px";
            node.textContent = b.text;
            el["bubbles"].appendChild(node);
        });
    }

    // Static program memory list (built once).
    function renderProgram() {
        el["prog-list"].innerHTML = "";
        cpuState.program.forEach((ins) => {
            const tr = document.createElement("tr");
            tr.className = "prog-row";
            tr.dataset.index = ins.addr;
            const off = (ins.addr * 2).toString(16).toUpperCase().padStart(2, "0");
            tr.innerHTML =
                '<td class="addr">0x' + off + "</td>" +
                '<td class="instr">' + ins.text.replace(/\s+/g, " ") + "</td>";
            el["prog-list"].appendChild(tr);
        });
        // The literal-pool word that "LDR R3, =x" reads (the 32-bit address of x).
        const lit = document.createElement("tr");
        lit.className = "prog-lit";
        lit.dataset.lit = "1";
        lit.innerHTML =
            '<td class="addr">0x0C</td>' +
            '<td class="instr">.word ' + ADDR.x + "</td>";
        el["prog-list"].appendChild(lit);
    }

    // Register bank table.
    function renderRegisters(regs, pc, irText, changed) {
        const rows = [
            ["R0", regs.R0],
            ["R1", regs.R1],
            ["R2", regs.R2],
            ["R3", regs.R3],
            ["PC", pc],
            ["IR", irText]
        ];
        el["reg-list"].innerHTML = "";
        rows.forEach(([name, val]) => {
            const isReg = name.charAt(0) === "R";   // R0..R3
            const nonzero = isReg && val !== 0;
            const flash = isReg && changed.includes(name);
            const display = name === "IR" ? val : (name === "PC" ? fmtAddr(val) : val);
            const tr = document.createElement("tr");
            tr.className = "reg-row";
            tr.innerHTML =
                '<td class="rname">' + name + "</td>" +
                '<td class="val-cell ' + (nonzero ? "nonzero " : "") + (flash ? "changed" : "") +
                    '">' + display + "</td>";
            el["reg-list"].appendChild(tr);
        });
    }

    // Data-memory (variables) table.
    function renderMemory(mem, changed, addrVar) {
        const rows = [
            [ADDR.x, "x", mem.x],
            [ADDR.y, "y", mem.y]
        ];
        el["ram-list"].innerHTML = "";
        rows.forEach(([addr, name, val]) => {
            const unknown = val === null || val === undefined;
            const flash = changed.includes(name);
            const addressed = name === addrVar;
            const valHtml = unknown
                ? '<span class="val-unknown">?</span>'
                : '<span class="' + (val !== 0 ? "nonzero " : "") + (flash ? "changed" : "") + '">' + val + "</span>";
            const tr = document.createElement("tr");
            tr.className = "ram-row" + (addressed ? " addressed" : "");
            tr.innerHTML =
                '<td class="addr">' + addr + "</td>" +
                '<td class="var">' + name + "</td>" +
                '<td class="val-cell">' + valHtml + "</td>";
            el["ram-list"].appendChild(tr);
        });
    }

    // Mini register list shown inside the Register File block.
    function renderRegfileMini(regs, changed) {
        el["blk-regs"].innerHTML = "";
        ["R0", "R1", "R2", "R3"].forEach((r) => {
            const div = document.createElement("div");
            div.className = "r" + (changed.includes(r) ? " changed" : "");
            div.innerHTML = '<span class="k">' + r + '</span><span class="v">' + regs[r] + "</span>";
            el["blk-regs"].appendChild(div);
        });
    }

    // Mini variable list shown inside the Data Memory block.
    function renderRamMini(mem, changed, addrVar) {
        el["blk-ram-mini"].innerHTML = "";
        [["x", mem.x], ["y", mem.y]].forEach(([k, v]) => {
            const div = document.createElement("div");
            div.className = "m" + (changed.includes(k) ? " changed" : "") + (k === addrVar ? " addressed" : "");
            const vTxt = (v === null || v === undefined) ? "?" : v;
            div.innerHTML = '<span class="k">' + k + '</span><span class="v">' + vTxt + "</span>";
            el["blk-ram-mini"].appendChild(div);
        });
    }

    /* =============================================================
     * MASTER RENDER — single source of truth for the screen
     * ============================================================= */
    function updateUI() {
        const idx = cpuState.stepIndex;
        const step = cpuState.sequence[idx];
        const { regs, mem, justChanged } = deriveState(idx);

        const stageKey = step.stage.toLowerCase();           // fetch/decode/...
        const irText = step.inst >= 0 ? cpuState.program[step.inst].text.replace(/\s+/g, " ") : "—";

        // 1. Diagram accent + zones + blocks + wires + bubbles
        el["diagram"].dataset.stage = ["fetch", "decode", "execute", "store"].includes(stageKey) ? stageKey : "idle";
        el.zones.forEach((z) => z.classList.toggle("active", z.dataset.stage === step.stage));
        highlightBlocks(step.blocks);
        highlightWires(step.wires);
        renderBubbles(step.bubbles);

        // 2. Live values inside diagram blocks
        el["blk-pc-val"].textContent = fmtAddr(step.pc);
        el["pc-badge-val"].textContent = fmtAddr(step.pc);
        el["blk-ir-val"].innerHTML = step.inst >= 0 ? shortMnemonic(step.inst) : "&mdash;";
        el["blk-imm-val"].textContent = step.immText || "\u2014";
        el["blk-alu-val"].textContent = regs.R2 !== 0 ? String(regs.R2) : (step.blocks.includes("blk-alu") ? "+" : "\u2014");
        renderRegfileMini(regs, justChanged.regs);
        renderRamMini(mem, justChanged.mem, step.memVar);

        // 3. Side panels
        // Program memory highlight (plus the literal-pool row)
        Array.from(el["prog-list"].children).forEach((tr) => {
            if (tr.dataset.lit) {
                tr.classList.toggle("active-lit", !!step.lit);
                return;
            }
            const i = Number(tr.dataset.index);
            tr.classList.toggle("active", i === step.inst);
            tr.classList.toggle("done", step.stage === "DONE" || (step.inst >= 0 && i < step.inst));
        });
        renderRegisters(regs, step.pc, irText, justChanged.regs);
        renderMemory(mem, justChanged.mem, step.memVar);

        // 4. Status bar
        el["status-desc"].innerHTML = step.desc;
        el.stageChips.forEach((c) => c.classList.toggle("active", c.dataset.stage === step.stage));

        // 5. Header chips + meta + progress
        el["chip-x"].textContent = "x = " + cpuState.memory.x;
        el["chip-y"].textContent = "y = " + (mem.y === null ? "?" : mem.y);
        const cycle = step.inst >= 0 ? step.inst + 1 : (step.stage === "DONE" ? cpuState.program.length : 0);
        el["meta-cycle"].textContent = cycle;
        el["meta-total"].textContent = cpuState.program.length;
        const pct = (idx / (cpuState.sequence.length - 1)) * 100;
        el["progress-fill"].style.width = pct + "%";

        // 6. Button availability
        const atEnd = idx >= cpuState.sequence.length - 1;
        el["btn-step"].disabled = atEnd;
    }

    // Short mnemonic for the cramped IR block.
    function shortMnemonic(instIndex) {
        return cpuState.program[instIndex].op;
    }

    /* =============================================================
     * CONTROL FLOW — load / reset / step / run / pause
     * ============================================================= */

    function readX() {
        let v = parseInt(el["input-x"].value, 10);
        if (Number.isNaN(v)) v = DEFAULT_X;
        v = Math.max(-999, Math.min(999, v));
        return v;
    }

    // Render the "nothing loaded yet" placeholder state. This is what the
    // page boots into, so pressing Load Program produces a visible change.
    function renderUnloaded() {
        cpuState.loaded = false;
        cpuState.sequence = [];
        cpuState.stepIndex = 0;
        const x = readX();

        // Neutralise the diagram.
        el["diagram"].dataset.stage = "idle";
        highlightBlocks([]);
        highlightWires([]);
        renderBubbles([]);
        el.zones.forEach((z) => z.classList.remove("active"));
        el.stageChips.forEach((c) => c.classList.remove("active"));

        // Diagram block values.
        el["blk-pc-val"].textContent = "0x08000000";
        el["pc-badge-val"].textContent = "0x08000000";
        el["blk-ir-val"].innerHTML = "&mdash;";
        el["blk-imm-val"].textContent = "\u2014";
        el["blk-alu-val"].textContent = "\u2014";
        renderRegfileMini({ R0: 0, R1: 0, R2: 0, R3: 0 }, []);
        renderRamMini({ x: x, y: null }, []);

        // Side panels: program list shows a prompt, tables show zeros.
        el["prog-list"].innerHTML =
            '<tr><td colspan="2" class="prog-empty">Press \u201CLoad Program\u201D to load the example</td></tr>';
        renderRegisters({ R0: 0, R1: 0, R2: 0, R3: 0 }, 0x08000000, "\u2014", []);
        renderMemory({ x: x, y: null }, []);

        // Status + header.
        el["status-desc"].innerHTML =
            'No program loaded. Press <b>Load Program</b> to load the ARM Cortex-M routine <b>y = x + 5</b> and initialise the CPU.';
        el["chip-x"].textContent = "x = " + x;
        el["chip-y"].textContent = "y = ?";
        el["meta-cycle"].textContent = 0;
        el["meta-total"].textContent = cpuState.program.length;
        el["progress-fill"].style.width = "0%";

        // Only Load Program (and the x input) are usable until loaded.
        el["btn-step"].disabled = true;
    }

    function loadProgram() {
        cpuState.memory.x = readX();
        cpuState.memory.y = null;
        cpuState.sequence = buildSequence(cpuState.memory.x);
        cpuState.stepIndex = 0;
        cpuState.loaded = true;
        el["input-x"].value = cpuState.memory.x;
        renderProgram();
        updateUI();
    }

    function resetSimulation() {
        if (!cpuState.loaded) { renderUnloaded(); return; }
        // Keep x but rebuild a fresh sequence and rewind to the start.
        cpuState.sequence = buildSequence(cpuState.memory.x);
        cpuState.memory.y = null;
        cpuState.stepIndex = 0;
        updateUI();
    }

    // Step: advance exactly ONE micro-stage, always in cycle order
    // FETCH -> DECODE -> EXECUTE -> STORE -> next instruction's FETCH ...
    function stepSimulation() {
        if (!cpuState.loaded) return false;
        if (cpuState.stepIndex >= cpuState.sequence.length - 1) return false;
        cpuState.stepIndex++;
        updateUI();
        return true;
    }

    // Single entry point for the Step button and the Right / Space keys.
    function doStep() {
        stepSimulation();
    }

    /* =============================================================
     * DIAGRAM SCALING — fit the fixed 860px canvas to its column
     * ============================================================= */
    function fitDiagram() {
        const wrap = el["diagram-wrap"];
        const diagram = el["diagram"];
        if (!wrap || !diagram) return;
        // Scale to fit both width and (when known) height; never upscale.
        const wScale = wrap.clientWidth / 1010;
        const hScale = wrap.clientHeight > 80 ? wrap.clientHeight / 615 : 1;
        const scale = Math.max(0.4, Math.min(1.4, wScale, hScale));
        diagram.style.transform = "scale(" + scale + ")";
    }

    /* =============================================================
     * EVENT WIRING
     * ============================================================= */
    function bindEvents() {
        el["btn-load"].addEventListener("click", loadProgram);
        el["btn-reset"].addEventListener("click", resetSimulation);
        el["btn-step"].addEventListener("click", doStep);

        // Rebuild the run whenever x changes so bubbles stay correct.
        el["input-x"].addEventListener("change", () => {
            if (cpuState.loaded) loadProgram();
            else renderUnloaded();
        });

        // Keyboard: arrows to step, space to run/pause.
        document.addEventListener("keydown", (e) => {
            if (e.target.tagName === "INPUT") return;
            if (e.key === "ArrowRight") { e.preventDefault(); doStep(); }
            else if (e.key === "ArrowLeft") {
                e.preventDefault();
                if (!cpuState.loaded) return;
                if (cpuState.stepIndex > 0) { cpuState.stepIndex--; updateUI(); }
            } else if (e.key === " ") {
                e.preventDefault();
                doStep();
            }
        });

        window.addEventListener("resize", fitDiagram);
    }

    /* =============================================================
     * BOOT
     * ============================================================= */
    function init() {
        try {
            cacheDom();
            bindEvents();
            renderUnloaded();   // boot into the "press Load Program" state
            fitDiagram();
        } catch (err) {
            // Surface any startup failure instead of silently doing nothing.
            const s = document.getElementById("status-desc");
            if (s) {
                s.innerHTML = '<b style="color:#f87171">Startup error:</b> ' +
                    (err && err.message ? err.message : String(err));
            }
            console.error("CPU visualizer init failed:", err);
        }
    }

    // Run now if the DOM is already parsed, otherwise wait for it.
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
