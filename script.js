/* ===================================================================
 * CPU EXECUTION VISUALIZER — simulation engine
 * -------------------------------------------------------------------
 * Fully unrolled micro-step simulator with dynamic equation compiler.
 * =================================================================== */

(function () {
    "use strict";

    const DEFAULT_X = 10;
    const ADDR = { x: "0x20000000", y: "0x20000004" };

    function fmtAddr(n) {
        return typeof n === "string"
            ? n
            : "0x" + (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
    }

    const cpuState = {
        equation: "x * 3 - 2",
        memory: { x: DEFAULT_X, y: null },
        sequence: [],
        stepIndex: 0,
        loaded: false,
        autoRunTimer: null,
        programCode: []
    };

    function addStep(S, step) {
        if (!step.bubbles) step.bubbles = [];
        if (!step.regs) step.regs = {};
        if (!step.mem) step.mem = {};
        if (!step.cpsr) step.cpsr = {};
        S.push(step);
    }

    const FLASH = 0x08000000;
    const next = (i) => FLASH + (i * 4) + 4;
    const off = (i) => "0x" + (i * 4).toString(16).toUpperCase().padStart(2, "0");

    // AST Parser using Shunting-yard
    function parseEquation(eq) {
        const tokens = eq.replace(/\s+/g, '').split(/([+\-*/()])/).filter(Boolean);
        const precedence = {'+': 1, '-': 1, '*': 2, '/': 2};
        const output = [];
        const ops = [];
        for (const token of tokens) {
            if (!isNaN(token) || token === 'x') {
                output.push(token);
            } else if (token === '(') {
                ops.push(token);
            } else if (token === ')') {
                while (ops.length && ops[ops.length - 1] !== '(') {
                    output.push(ops.pop());
                }
                ops.pop(); // pop '('
            } else {
                while (ops.length && ops[ops.length - 1] !== '(' && precedence[ops[ops.length - 1]] >= precedence[token]) {
                    output.push(ops.pop());
                }
                ops.push(token);
            }
        }
        while (ops.length) {
            output.push(ops.pop());
        }
        return output;
    }

    // Compiler mapping postfix to ARM assembly and recording values
    function compile(postfix, x_val) {
        const code = [];
        let addr = 0;
        
        code.push({ addr: addr++, text: "LDR  R3, =x", op: "LDR", type: "LIT" });
        
        const regStack = []; 
        const freeRegs = [0, 1, 2];
        const valStack = [];
        const regValues = {0: 0, 1: 0, 2: 0};
        
        for (const token of postfix) {
            if (token === 'x') {
                if (freeRegs.length === 0) throw new Error("Expression too complex! Register spill.");
                const reg = freeRegs.shift();
                regStack.push(reg);
                code.push({ addr: addr++, text: `LDR  R${reg}, [R3]`, op: "LDR", type: "LDR_VAR", dest: reg, val: x_val });
                valStack.push(x_val);
                regValues[reg] = x_val;
            } else if (!isNaN(token)) {
                if (freeRegs.length === 0) throw new Error("Expression too complex! Register spill.");
                const reg = freeRegs.shift();
                regStack.push(reg);
                const num = parseInt(token, 10);
                code.push({ addr: addr++, text: `MOVS R${reg}, #${num}`, op: "MOVS", type: "IMM", dest: reg, imm: num });
                valStack.push(num);
                regValues[reg] = num;
            } else {
                if (regStack.length < 2) throw new Error("Invalid expression syntax.");
                const rightReg = regStack.pop();
                const leftReg = regStack.pop();
                const rightVal = valStack.pop();
                const leftVal = valStack.pop();
                
                let res;
                if (token === '+') {
                    res = leftVal + rightVal;
                    code.push({ addr: addr++, text: `ADDS R${leftReg}, R${leftReg}, R${rightReg}`, op: "ADDS", type: "OP", dest: leftReg, src1: leftReg, src2: rightReg, calc: res, v1: leftVal, v2: rightVal });
                } else if (token === '-') {
                    res = leftVal - rightVal;
                    code.push({ addr: addr++, text: `SUBS R${leftReg}, R${leftReg}, R${rightReg}`, op: "SUBS", type: "OP", dest: leftReg, src1: leftReg, src2: rightReg, calc: res, v1: leftVal, v2: rightVal });
                } else if (token === '*') {
                    res = leftVal * rightVal;
                    code.push({ addr: addr++, text: `MULS R${leftReg}, R${leftReg}, R${rightReg}`, op: "MULS", type: "OP", dest: leftReg, src1: leftReg, src2: rightReg, calc: res, v1: leftVal, v2: rightVal });
                } else {
                    throw new Error("Unsupported operator: " + token);
                }
                regStack.push(leftReg);
                freeRegs.unshift(rightReg);
                valStack.push(res);
                regValues[leftReg] = res;
            }
        }
        
        if (regStack.length !== 1) throw new Error("Invalid expression format.");
        const finalReg = regStack.pop();
        const finalVal = valStack.pop();
        code.push({ addr: addr++, text: `STR  R${finalReg}, [R3, #4]`, op: "STR", type: "STR", src: finalReg, val: finalVal });
        
        return { code, finalVal };
    }

    // Sequence Generator from Assembly Code
    function buildSequence(code, finalVal) {
        const S = [];
        
        addStep(S, { inst: -1, stage: "IDLE", pc: FLASH, desc: `System ready. Compiled expression: <b>${cpuState.equation}</b>.`, blocks: [], wires: [] });

        for (const inst of code) {
            const pc = FLASH + (inst.addr * 4);
            const nxt = next(inst.addr);
            const offsetStr = off(inst.addr);

            // 1. FETCH
            addStep(S, { inst: inst.addr, stage: "FETCH", pc: pc, desc: `<b>Fetch:</b> <code>${inst.text}</code>`, blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"], bubbles: [{wire: "pc-ir", text: offsetStr}] });

            // 2. DECODE + 3. EXECUTE + 4. STORE
            if (inst.type === "LIT") {
                addStep(S, { inst: inst.addr, stage: "DECODE", pc: nxt, lit: true, desc: "<b>Decode:</b> PC-relative literal load.", blocks: ["blk-ir", "blk-decoder", "blk-imm"], wires: ["ir-dec", "dec-imm"], immText: ADDR.x });
                addStep(S, { inst: inst.addr, stage: "EXECUTE", pc: nxt, lit: true, desc: "<b>Execute:</b> Read literal pool.", blocks: ["blk-imm"], wires: [], immText: ADDR.x });
                addStep(S, { inst: inst.addr, stage: "STORE", pc: nxt, desc: "<b>Write-back:</b> R3 &larr; " + ADDR.x, blocks: ["blk-imm", "blk-regfile"], wires: ["imm-wb"], immText: ADDR.x, bubbles: [{wire: "imm-wb", text: ADDR.x, kind: "addr"}], regs: {R3: ADDR.x} });
            } 
            else if (inst.type === "LDR_VAR") {
                addStep(S, { inst: inst.addr, stage: "DECODE", pc: nxt, memVar: "x", desc: "<b>Decode:</b> Register-indirect load.", blocks: ["blk-ir", "blk-decoder", "blk-regfile", "blk-memif"], wires: ["ir-dec", "dec-reg", "dec-mem"] });
                addStep(S, { inst: inst.addr, stage: "EXECUTE", pc: nxt, memVar: "x", desc: "<b>Execute:</b> Read SRAM at R3.", blocks: ["blk-regfile", "blk-memif", "blk-ram"], wires: ["reg-mem", "mem-ram", "ram-mem"], bubbles: [{wire: "reg-mem", text: ADDR.x, kind: "addr"}, {wire: "ram-mem", text: String(inst.val)}] });
                addStep(S, { inst: inst.addr, stage: "STORE", pc: nxt, desc: `<b>Write-back:</b> R${inst.dest} &larr; ${inst.val}`, blocks: ["blk-memif", "blk-regfile"], wires: ["mem-wb"], bubbles: [{wire: "mem-wb", text: String(inst.val)}], regs: {[ `R${inst.dest}` ]: inst.val} });
            }
            else if (inst.type === "IMM") {
                addStep(S, { inst: inst.addr, stage: "DECODE", pc: nxt, desc: "<b>Decode:</b> Move immediate.", blocks: ["blk-ir", "blk-decoder", "blk-imm"], wires: ["ir-dec", "dec-imm"], immText: `#${inst.imm}` });
                addStep(S, { inst: inst.addr, stage: "EXECUTE", pc: nxt, desc: "<b>Execute:</b> Immediate ready.", blocks: ["blk-imm"], wires: [], immText: `#${inst.imm}` });
                addStep(S, { inst: inst.addr, stage: "STORE", pc: nxt, desc: `<b>Write-back:</b> R${inst.dest} &larr; ${inst.imm}`, blocks: ["blk-imm", "blk-regfile"], wires: ["imm-wb"], immText: `#${inst.imm}`, bubbles: [{wire: "imm-wb", text: String(inst.imm)}], regs: {[ `R${inst.dest}` ]: inst.imm}, cpsr: {N: inst.imm<0?1:0, Z: inst.imm===0?1:0, C:0, V:0} });
            }
            else if (inst.type === "OP") {
                const n = inst.calc < 0 ? 1 : 0, z = inst.calc === 0 ? 1 : 0;
                addStep(S, { inst: inst.addr, stage: "DECODE", pc: nxt, desc: `<b>Decode:</b> Read R${inst.src1}, R${inst.src2}.`, blocks: ["blk-ir", "blk-decoder", "blk-regfile"], wires: ["ir-dec", "dec-reg"] });
                addStep(S, { inst: inst.addr, stage: "EXECUTE", pc: nxt, desc: `<b>Execute:</b> ALU computes ${inst.v1} ${inst.op.replace('S','')} ${inst.v2} = ${inst.calc}`, blocks: ["blk-regfile", "blk-alu"], wires: ["reg-alu-a", "reg-alu-b"], bubbles: [{wire: "reg-alu-a", text: String(inst.v1)}, {wire: "reg-alu-b", text: String(inst.v2)}] });
                addStep(S, { inst: inst.addr, stage: "STORE", pc: nxt, desc: `<b>Write-back:</b> R${inst.dest} &larr; ${inst.calc}`, blocks: ["blk-alu", "blk-regfile"], wires: ["alu-wb"], bubbles: [{wire: "alu-wb", text: String(inst.calc)}], regs: {[ `R${inst.dest}` ]: inst.calc}, cpsr: {N: n, Z: z, C: 0, V: 0} });
            }
            else if (inst.type === "STR") {
                addStep(S, { inst: inst.addr, stage: "DECODE", pc: nxt, memVar: "y", desc: `<b>Decode:</b> Read R${inst.src}, R3, extract #4.`, blocks: ["blk-ir", "blk-decoder", "blk-regfile", "blk-imm"], wires: ["ir-dec", "dec-reg", "dec-imm"], immText: "#4" });
                addStep(S, { inst: inst.addr, stage: "EXECUTE", pc: nxt, memVar: "y", desc: "<b>Execute:</b> ALU computes Address R3 + 4.", blocks: ["blk-regfile", "blk-imm", "blk-alu", "blk-memif"], wires: ["reg-alu-a", "imm-alu", "alu-mem", "reg-mem"], immText: "#4", bubbles: [{wire: "reg-alu-a", text: ADDR.x, kind:"addr"}, {wire: "imm-alu", text: "4"}, {wire: "alu-mem", text: ADDR.y, kind:"addr"}, {wire: "reg-mem", text: String(inst.val)}] });
                addStep(S, { inst: inst.addr, stage: "STORE", pc: nxt, memVar: "y", desc: `<b>Store:</b> SRAM[${ADDR.y}] &larr; ${inst.val}`, blocks: ["blk-memif", "blk-ram"], wires: ["mem-ram"], bubbles: [{wire: "mem-ram", text: String(inst.val)}], mem: {y: inst.val} });
            }
        }

        const lastInst = code[code.length - 1];
        addStep(S, { inst: -1, stage: "DONE", pc: next(lastInst.addr), desc: "<b>Program complete.</b> y = " + finalVal, blocks: [], wires: [] });
        return S;
    }

    function deriveState(idx) {
        const regs = { R0: 0, R1: 0, R2: 0, R3: 0 };
        const mem = { x: cpuState.memory.x, y: null };
        const cpsr = { N: 0, Z: 0, C: 0, V: 0 };
        for (let i = 0; i <= idx; i++) {
            if (cpuState.sequence[i].regs) Object.assign(regs, cpuState.sequence[i].regs);
            if (cpuState.sequence[i].mem) Object.assign(mem, cpuState.sequence[i].mem);
            if (cpuState.sequence[i].cpsr) Object.assign(cpsr, cpuState.sequence[i].cpsr);
        }
        const justChanged = {
            regs: cpuState.sequence[idx].regs ? Object.keys(cpuState.sequence[idx].regs) : [],
            mem: cpuState.sequence[idx].mem ? Object.keys(cpuState.sequence[idx].mem) : [],
            cpsr: cpuState.sequence[idx].cpsr ? Object.keys(cpuState.sequence[idx].cpsr) : []
        };
        return { regs, mem, cpsr, justChanged };
    }

    const el = {};
    function cacheDom() {
        const ids = [
            "input-x", "equation-input",
            "btn-load", "btn-step", "btn-run", "btn-reset",
            "diagram-wrap", "diagram", "bubbles",
            "prog-list", "ram-list", "reg-list",
            "blk-pc-val", "blk-ir-val", "blk-imm-val", "blk-alu-val",
            "blk-regs", "blk-ram-mini", "pc-badge-val",
            "status-desc", "progress-fill", "meta-cycle", "meta-total",
            "chip-x", "chip-y", "cpsr-n", "cpsr-z", "cpsr-c", "cpsr-v"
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

    function highlightBlocks(ids) {
        for (const key in el.blocks) el.blocks[key].classList.toggle("active", ids.includes(key));
    }

    function highlightWires(ids) {
        for (const key in el.wires) el.wires[key].classList.toggle("active", ids.includes(key));
    }

    function renderBubbles(bubbles) {
        el["bubbles"].innerHTML = "";
        bubbles.forEach((b) => {
            const node = document.createElement("div");
            node.className = "bubble-moving" + (b.kind === "addr" ? " addr" : "");
            const wireEl = document.getElementById("wire-" + b.wire);
            if (wireEl) {
                const pathData = wireEl.getAttribute("d");
                node.style.offsetPath = `path('${pathData}')`;
            }
            node.textContent = b.text;
            el["bubbles"].appendChild(node);
        });
    }

    function renderProgram() {
        el["prog-list"].innerHTML = "";
        cpuState.programCode.forEach((ins) => {
            const tr = document.createElement("tr");
            tr.className = "prog-row";
            tr.dataset.index = ins.addr;
            const offset = (ins.addr * 4).toString(16).toUpperCase().padStart(2, "0");
            tr.innerHTML = `<td class="addr">0x${offset}</td><td class="instr">${ins.text.replace(/\s+/g, " ")}</td>`;
            el["prog-list"].appendChild(tr);
        });
        const lit = document.createElement("tr");
        lit.className = "prog-lit";
        lit.dataset.lit = "1";
        const litOffset = (cpuState.programCode.length * 4).toString(16).toUpperCase().padStart(2, "0");
        lit.innerHTML = `<td class="addr">0x${litOffset}</td><td class="instr">.word ${ADDR.x}</td>`;
        el["prog-list"].appendChild(lit);
    }

    function renderRegisters(regs, pc, irText, changed) {
        const rows = [ ["R0", regs.R0], ["R1", regs.R1], ["R2", regs.R2], ["R3", regs.R3], ["PC", pc], ["IR", irText] ];
        el["reg-list"].innerHTML = "";
        rows.forEach(([name, val]) => {
            const isReg = name.charAt(0) === "R";
            const nonzero = isReg && val !== 0;
            const flash = isReg && changed.includes(name);
            const display = name === "IR" ? val : (name === "PC" ? fmtAddr(val) : val);
            const tr = document.createElement("tr");
            tr.className = "reg-row";
            tr.innerHTML = `<td class="rname">${name}</td><td class="val-cell ${nonzero ? "nonzero " : ""}${flash ? "changed" : ""}">${display}</td>`;
            el["reg-list"].appendChild(tr);
        });
    }

    function renderMemory(mem, changed, addrVar) {
        const rows = [ [ADDR.x, "x", mem.x], [ADDR.y, "y", mem.y] ];
        el["ram-list"].innerHTML = "";
        rows.forEach(([addr, name, val]) => {
            const unknown = val === null || val === undefined;
            const flash = changed.includes(name);
            const addressed = name === addrVar;
            const valHtml = unknown ? '<span class="val-unknown">?</span>' : `<span class="${val !== 0 ? "nonzero " : ""}${flash ? "changed" : ""}">${val}</span>`;
            const tr = document.createElement("tr");
            tr.className = `ram-row${addressed ? " addressed" : ""}`;
            tr.innerHTML = `<td class="addr">${addr}</td><td class="var">${name}</td><td class="val-cell">${valHtml}</td>`;
            el["ram-list"].appendChild(tr);
        });
    }

    function renderRegfileMini(regs, changed) {
        el["blk-regs"].innerHTML = "";
        ["R0", "R1", "R2", "R3"].forEach((r) => {
            const div = document.createElement("div");
            div.className = "r" + (changed.includes(r) ? " changed" : "");
            div.innerHTML = `<span class="k">${r}</span><span class="v">${regs[r]}</span>`;
            el["blk-regs"].appendChild(div);
        });
    }

    function renderRamMini(mem, changed, addrVar) {
        el["blk-ram-mini"].innerHTML = "";
        [["x", mem.x], ["y", mem.y]].forEach(([k, v]) => {
            const div = document.createElement("div");
            div.className = "m" + (changed.includes(k) ? " changed" : "") + (k === addrVar ? " addressed" : "");
            const vTxt = (v === null || v === undefined) ? "?" : v;
            div.innerHTML = `<span class="k">${k}</span><span class="v">${vTxt}</span>`;
            el["blk-ram-mini"].appendChild(div);
        });
    }

    function updateUI() {
        const idx = cpuState.stepIndex;
        const step = cpuState.sequence[idx];
        const { regs, mem, cpsr, justChanged } = deriveState(idx);

        const stageKey = step.stage.toLowerCase();
        let irText = "—";
        if (step.inst >= 0) {
            const ins = cpuState.programCode.find(c => c.addr === step.inst);
            if (ins) irText = ins.text.replace(/\s+/g, " ");
        }

        el["diagram"].dataset.stage = ["fetch", "decode", "execute", "store"].includes(stageKey) ? stageKey : "idle";
        el.zones.forEach((z) => z.classList.toggle("active", z.dataset.stage === step.stage));
        highlightBlocks(step.blocks);
        highlightWires(step.wires);
        renderBubbles(step.bubbles);

        el["blk-pc-val"].textContent = fmtAddr(step.pc);
        el["pc-badge-val"].textContent = fmtAddr(step.pc);
        
        let opMnemo = "&mdash;";
        if (step.inst >= 0) {
            const ins = cpuState.programCode.find(c => c.addr === step.inst);
            if (ins) opMnemo = ins.op;
        }
        el["blk-ir-val"].innerHTML = opMnemo;
        
        el["blk-imm-val"].textContent = step.immText || "—";
        // Show output of ALU, usually dest register but simple heuristic here
        let aluVal = "—";
        if (step.blocks.includes("blk-alu") && stageKey !== "fetch" && stageKey !== "decode") {
            aluVal = "*";
            if (step.inst >= 0) {
                const ins = cpuState.programCode.find(c => c.addr === step.inst);
                if (ins && ins.type === "OP") aluVal = String(ins.calc);
            }
        }
        el["blk-alu-val"].textContent = aluVal;
        
        renderRegfileMini(regs, justChanged.regs);
        renderRamMini(mem, justChanged.mem, step.memVar);

        ["N", "Z", "C", "V"].forEach(f => {
            const elF = el["cpsr-" + f.toLowerCase()];
            if (elF) elF.classList.toggle("active", cpsr[f] === 1);
        });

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

        el["status-desc"].innerHTML = step.desc;
        el.stageChips.forEach((c) => c.classList.toggle("active", c.dataset.stage === step.stage));

        el["chip-x"].textContent = "x = " + cpuState.memory.x;
        el["chip-y"].textContent = "y = " + (mem.y === null ? "?" : mem.y);
        
        el["meta-cycle"].textContent = idx;
        el["meta-total"].textContent = Math.max(0, cpuState.sequence.length - 1);
        const pct = cpuState.sequence.length > 1 ? (idx / (cpuState.sequence.length - 1)) * 100 : 0;
        el["progress-fill"].style.width = pct + "%";

        const atEnd = idx >= cpuState.sequence.length - 1;
        el["btn-step"].disabled = atEnd;
        if (atEnd && cpuState.autoRunTimer) toggleAutoRun();
    }

    function readX() {
        let v = parseInt(el["input-x"].value, 10);
        if (Number.isNaN(v)) v = DEFAULT_X;
        v = Math.max(-999, Math.min(999, v));
        return v;
    }

    function renderUnloaded(errMsg) {
        if (cpuState.autoRunTimer) toggleAutoRun();
        cpuState.loaded = false;
        cpuState.sequence = [];
        cpuState.stepIndex = 0;
        const x = readX();

        el["diagram"].dataset.stage = "idle";
        highlightBlocks([]); highlightWires([]); renderBubbles([]);
        el.zones.forEach((z) => z.classList.remove("active"));
        el.stageChips.forEach((c) => c.classList.remove("active"));

        el["blk-pc-val"].textContent = "0x08000000";
        el["pc-badge-val"].textContent = "0x08000000";
        el["blk-ir-val"].innerHTML = "&mdash;";
        el["blk-imm-val"].textContent = "—";
        el["blk-alu-val"].textContent = "—";
        renderRegfileMini({ R0: 0, R1: 0, R2: 0, R3: 0 }, []);
        renderRamMini({ x: x, y: null }, []);
        ["N", "Z", "C", "V"].forEach(f => {
            const elF = el["cpsr-" + f.toLowerCase()];
            if (elF) elF.classList.remove("active");
        });

        el["prog-list"].innerHTML = '<tr><td colspan="2" class="prog-empty">Type an equation and press \u201CCompile & Load\u201D</td></tr>';
        renderRegisters({ R0: 0, R1: 0, R2: 0, R3: 0 }, 0x08000000, "—", []);
        renderMemory({ x: x, y: null }, []);

        if (errMsg) {
            el["status-desc"].innerHTML = `<b style="color:#f87171">Compile Error:</b> ${errMsg}`;
        } else {
            el["status-desc"].innerHTML = 'No program compiled. Type an equation and press <b>Compile & Load</b>.';
        }
        
        el["chip-x"].textContent = "x = " + x;
        el["chip-y"].textContent = "y = ?";
        el["meta-cycle"].textContent = 0;
        el["meta-total"].textContent = 0;
        el["progress-fill"].style.width = "0%";

        el["btn-step"].disabled = true;
        el["btn-run"].disabled = true;
    }

    function loadProgram() {
        if (cpuState.autoRunTimer) toggleAutoRun();
        cpuState.equation = el["equation-input"].value;
        cpuState.memory.x = readX();
        cpuState.memory.y = null;
        
        try {
            const postfix = parseEquation(cpuState.equation);
            if (postfix.length === 0) throw new Error("Empty equation.");
            const compiled = compile(postfix, cpuState.memory.x);
            cpuState.programCode = compiled.code;
            cpuState.sequence = buildSequence(compiled.code, compiled.finalVal);
            cpuState.stepIndex = 0;
            cpuState.loaded = true;
            el["input-x"].value = cpuState.memory.x;
            el["btn-run"].disabled = false;
            renderProgram();
            updateUI();
        } catch (e) {
            renderUnloaded(e.message);
        }
    }

    function resetSimulation() {
        if (!cpuState.loaded) { renderUnloaded(); return; }
        if (cpuState.autoRunTimer) toggleAutoRun();
        // re-evaluate in case X changed
        loadProgram();
    }

    function stepSimulation() {
        if (!cpuState.loaded) return false;
        if (cpuState.stepIndex >= cpuState.sequence.length - 1) return false;
        cpuState.stepIndex++;
        updateUI();
        return true;
    }

    function toggleAutoRun() {
        if (cpuState.autoRunTimer) {
            clearInterval(cpuState.autoRunTimer);
            cpuState.autoRunTimer = null;
            el["btn-run"].innerHTML = "Run &raquo;";
            el["btn-run"].classList.remove("active-run");
        } else {
            if (!cpuState.loaded || cpuState.stepIndex >= cpuState.sequence.length - 1) return;
            el["btn-run"].innerHTML = "Pause";
            el["btn-run"].classList.add("active-run");
            cpuState.autoRunTimer = setInterval(() => {
                if (!stepSimulation()) toggleAutoRun();
            }, 800);
        }
    }

    function fitDiagram() {
        const wrap = el["diagram-wrap"];
        const diagram = el["diagram"];
        if (!wrap || !diagram) return;
        const wScale = wrap.clientWidth / 1010;
        const hScale = wrap.clientHeight > 80 ? wrap.clientHeight / 615 : 1;
        const scale = Math.max(0.4, Math.min(1.4, wScale, hScale));
        diagram.style.transform = "scale(" + scale + ")";
    }

    function bindEvents() {
        el["btn-load"].addEventListener("click", loadProgram);
        el["btn-reset"].addEventListener("click", resetSimulation);
        el["btn-step"].addEventListener("click", () => {
            if (cpuState.autoRunTimer) toggleAutoRun();
            stepSimulation();
        });
        el["btn-run"].addEventListener("click", toggleAutoRun);

        el["input-x"].addEventListener("change", () => {
            if (cpuState.loaded) loadProgram();
            else renderUnloaded();
        });

        // Trigger load on enter key in equation input
        el["equation-input"].addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                loadProgram();
            }
        });

        document.addEventListener("keydown", (e) => {
            if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
            if (e.key === "ArrowRight") {
                e.preventDefault();
                if (cpuState.autoRunTimer) toggleAutoRun();
                stepSimulation();
            }
            else if (e.key === "ArrowLeft") {
                e.preventDefault();
                if (!cpuState.loaded) return;
                if (cpuState.autoRunTimer) toggleAutoRun();
                if (cpuState.stepIndex > 0) { cpuState.stepIndex--; updateUI(); }
            } else if (e.key === " ") {
                e.preventDefault();
                toggleAutoRun();
            }
        });

        window.addEventListener("resize", fitDiagram);
    }

    function init() {
        try {
            cacheDom();
            bindEvents();
            renderUnloaded();
            fitDiagram();
            // Automatically compile the initial default "x * 3 - 2"
            loadProgram();
        } catch (err) {
            const s = document.getElementById("status-desc");
            if (s) s.innerHTML = '<b style="color:#f87171">Startup error:</b> ' + (err.message || String(err));
            console.error("CPU visualizer init failed:", err);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
