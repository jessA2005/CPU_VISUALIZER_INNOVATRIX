/* ===================================================================
 * CPU EXECUTION VISUALIZER — simulation engine
 * -------------------------------------------------------------------
 * Two ways in:
 *   - Assembly mode: write any program in a small ARM-Thumb-like
 *     instruction set (registers, loads/stores, arithmetic, compare,
 *     branches, labels/loops) and watch it actually assemble and run.
 *   - Equation mode: type a math expression in x; it's compiled into
 *     that same assembly language, then run through the identical
 *     engine — so both modes share one simulator, not two.
 *
 * Design notes
 *  - Parsing/interpretation is fully separate from UI rendering.
 *  - The interpreter concretely executes the program once (given a
 *    starting x) to produce a trace of real values, which is then
 *    expanded into micro-steps (one per pipeline stage). The UI is a
 *    pure function of (sequence, stepIndex).
 *  - A safety cap stops runaway loops from hanging the browser.
 * =================================================================== */

(function () {
    "use strict";

    /* =============================================================
     * CONSTANTS
     * ============================================================= */
    const DEFAULT_X = 10;
    const FLASH = 0x08000000;
    const SRAM_BASE = 0x20000000; // x, y, and any DCD-declared variables live here, 4 bytes apart
    const MAX_EXEC_STEPS = 400; // safety cap against infinite loops
    const PIPELINE_MAX_DYNAMIC = 60; // keep the timing grid readable — very long loops fall back to normal stepping
    const REG_LIST = ["R0", "R1", "R2", "R3", "R4", "R5", "R6", "R7"];
    const BRANCH_OPS = ["B", "BEQ", "BNE", "BGT", "BLT", "BGE", "BLE"];
    // Real ARM assembler directives (AREA, ENTRY, END, ...) — accepted but no-op.
    const DIRECTIVES = /^(AREA|ENTRY|END|EXPORT|IMPORT|GLOBAL|ALIGN|THUMB|ARM|CODE16|CODE32|PRESERVE8|GET|INCLUDE|REQUIRE8|EQU)\b/i;

    function zeroRegs() {
        const r = {};
        REG_LIST.forEach((n) => { r[n] = 0; });
        return r;
    }

    function fmtAddr(n) {
        return typeof n === "string" ? n : "0x" + (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
    }
    function hexOff(idx) { return "0x" + (idx * 4).toString(16).toUpperCase().padStart(2, "0"); }
    function addrOf(idx) { return FLASH + idx * 4; }
    function pcDecOffset(pc) { return "(" + (pc - FLASH) + ")"; } // small, human-scale decimal — mirrors the Program Memory column
    function setPcBadge(pc) {
        if (el["pc-badge-val"]) el["pc-badge-val"].textContent = fmtAddr(pc);
        if (el["pc-badge-dec"]) el["pc-badge-dec"].textContent = pcDecOffset(pc);
    }

    // Builds name -> address for x, y, and any DCD-declared variables, in
    // declaration order, 4 bytes apart starting at SRAM_BASE.
    function buildMemMap(dataVars) {
        const memMap = { x: SRAM_BASE, y: SRAM_BASE + 4 };
        let next = SRAM_BASE + 8;
        Object.keys(dataVars).forEach((name) => {
            if (!memMap.hasOwnProperty(name)) { memMap[name] = next; next += 4; }
        });
        return memMap;
    }

    const EXAMPLES = {
        arith:
            "; y = x + 5\n" +
            "LDR  R3, =x\n" +
            "LDR  R0, [R3]\n" +
            "MOVS R1, #5\n" +
            "ADDS R2, R0, R1\n" +
            "STR  R2, [R3, #4]\n",
        branch:
            "; y = max(x, 5)\n" +
            "LDR  R3, =x\n" +
            "LDR  R0, [R3]\n" +
            "MOVS R1, #5\n" +
            "CMP  R0, R1\n" +
            "BGT  take_x\n" +
            "MOV  R2, R1\n" +
            "B    store\n" +
            "take_x:\n" +
            "MOV  R2, R0\n" +
            "store:\n" +
            "STR  R2, [R3, #4]\n",
        loop:
            "; y = 1 + 2 + ... + x\n" +
            "LDR  R3, =x\n" +
            "LDR  R0, [R3]   ; R0 = counter\n" +
            "MOVS R1, #0     ; R1 = running sum\n" +
            "loop:\n" +
            "CMP  R0, #0\n" +
            "BLE  done\n" +
            "ADD  R1, R1, R0\n" +
            "SUB  R0, R0, #1\n" +
            "B    loop\n" +
            "done:\n" +
            "STR  R1, [R3, #4]\n"
    };

    /* =============================================================
     * ASSEMBLER — text -> { program, labels, errors }
     * ============================================================= */
    function isReg(tok) { return typeof tok === "string" && /^R[0-7]$/i.test(tok); }

    // Splits "R2, [R3, #4]" into ["R2", "[R3, #4]"] without breaking on
    // the comma inside the brackets.
    function splitArgs(argsRaw) {
        if (!argsRaw) return [];
        const parts = [];
        let depth = 0, cur = "";
        for (let i = 0; i < argsRaw.length; i++) {
            const ch = argsRaw[i];
            if (ch === "[") depth++;
            if (ch === "]") depth--;
            if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; }
            else cur += ch;
        }
        if (cur.trim()) parts.push(cur.trim());
        return parts;
    }

    function badForm(ins, expected) {
        return { line: ins.line, message: "\u201c" + ins.raw + "\u201d isn't valid. Expected: " + expected };
    }

    function parseAssembly(source) {
        const lines = source.split("\n");
        const program = [];
        const labels = {};
        const dataVars = {}; // name -> initial value, from DCD declarations
        const errors = [];

        const SUPPORTED = new Set(["LDR", "STR", "MOV", "MOVS", "ADD", "ADDS", "SUB", "SUBS", "MUL", "MULS", "SDIV", "CMP"].concat(BRANCH_OPS));

        lines.forEach((rawLine, lineIdx) => {
            const lineNo = lineIdx + 1;
            const indented = /^[ \t]/.test(rawLine); // before trimming — real ARM style: labels at column 0, instructions indented
            let line = rawLine.replace(/;.*$/, "").replace(/\/\/.*$/, "").trim();
            if (!line) return;

            // Assembler directives (AREA, ENTRY, END, ...) — accepted, no-op.
            if (DIRECTIVES.test(line)) return;

            // Data declaration:  NAME DCD value  (declares a named SRAM variable)
            const dcdMatch = line.match(/^([A-Za-z_]\w*)\s+DCD\s+(-?\d+)\s*$/i);
            if (dcdMatch) {
                const varName = dcdMatch[1];
                if (dataVars.hasOwnProperty(varName)) {
                    errors.push({ line: lineNo, message: "Variable \u201c" + varName + "\u201d is declared more than once." });
                }
                dataVars[varName] = parseInt(dcdMatch[2], 10);
                return;
            }

            // Bare (colon-less) label on its own line — the classic ARM
            // assembler column style: no leading whitespace, single word,
            // and not itself a recognized instruction mnemonic.
            if (!indented) {
                const bareLabelMatch = line.match(/^([A-Za-z_]\w*)$/);
                if (bareLabelMatch && !SUPPORTED.has(bareLabelMatch[1].toUpperCase())) {
                    const labelName = bareLabelMatch[1];
                    if (labels.hasOwnProperty(labelName)) {
                        errors.push({ line: lineNo, message: "Label \u201c" + labelName + "\u201d is defined more than once." });
                    }
                    labels[labelName] = program.length;
                    return;
                }
            }

            // Colon-style label, optionally with an instruction on the same line.
            const labelMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
            let rest = line;
            if (labelMatch) {
                const labelName = labelMatch[1];
                if (labels.hasOwnProperty(labelName)) {
                    errors.push({ line: lineNo, message: "Label \u201c" + labelName + "\u201d is defined more than once." });
                }
                labels[labelName] = program.length;
                rest = labelMatch[2].trim();
                if (!rest) return;
            }

            const opMatch = rest.match(/^(\S+)\s*(.*)$/);
            if (!opMatch) return;
            const op = opMatch[1].toUpperCase();
            const args = splitArgs(opMatch[2].trim());

            program.push({ addr: program.length * 4, index: program.length, op: op, args: args, raw: line, line: lineNo });
        });

        program.forEach((ins) => {
            if (!SUPPORTED.has(ins.op)) { errors.push({ line: ins.line, message: "Unknown instruction \u201c" + ins.op + "\u201d." }); return; }
            const a = ins.args;
            switch (ins.op) {
                case "LDR": {
                    if (a.length !== 2 || !isReg(a[0])) { errors.push(badForm(ins, "LDR Rd, =symbol  or  LDR Rd, [Rn]  or  LDR Rd, [Rn, #imm]")); break; }
                    const src = a[1];
                    if (src.startsWith("=")) {
                        const sym = src.slice(1).trim();
                        if (sym !== "x" && sym !== "y" && !dataVars.hasOwnProperty(sym) && !/^-?\d+$/.test(sym)) {
                            errors.push({ line: ins.line, message: "LDR literal \u201c=" + sym + "\u201d isn't x, y, a declared DCD variable, or a number." });
                        }
                    } else if (!/^\[\s*R[0-7]\s*(,\s*#-?\d+\s*)?\]$/i.test(src)) {
                        errors.push(badForm(ins, "LDR Rd, =symbol  or  LDR Rd, [Rn]  or  LDR Rd, [Rn, #imm]"));
                    }
                    break;
                }
                case "STR":
                    if (a.length !== 2 || !isReg(a[0]) || !/^\[\s*R[0-7]\s*(,\s*#-?\d+\s*)?\]$/i.test(a[1])) {
                        errors.push(badForm(ins, "STR Rd, [Rn]  or  STR Rd, [Rn, #imm]"));
                    }
                    break;
                case "MOV":
                    if (a.length !== 2 || !isReg(a[0]) || !isReg(a[1])) errors.push(badForm(ins, "MOV Rd, Rn"));
                    break;
                case "MOVS":
                    if (a.length !== 2 || !isReg(a[0]) || !/^#-?\d+$/.test(a[1])) errors.push(badForm(ins, "MOVS Rd, #imm"));
                    break;
                case "ADD": case "ADDS": case "SUB": case "SUBS": case "MUL": case "MULS": case "SDIV":
                    if (a.length !== 3 || !isReg(a[0]) || !isReg(a[1]) || !(isReg(a[2]) || /^#-?\d+$/.test(a[2]))) {
                        errors.push(badForm(ins, ins.op + " Rd, Rn, Rm  or  " + ins.op + " Rd, Rn, #imm"));
                    }
                    break;
                case "CMP":
                    if (a.length !== 2 || !isReg(a[0]) || !(isReg(a[1]) || /^#-?\d+$/.test(a[1]))) {
                        errors.push(badForm(ins, "CMP Rn, Rm  or  CMP Rn, #imm"));
                    }
                    break;
                default: // branches
                    if (a.length !== 1) { errors.push(badForm(ins, ins.op + " label")); break; }
                    if (!labels.hasOwnProperty(a[0])) errors.push({ line: ins.line, message: "Undefined label \u201c" + a[0] + "\u201d." });
            }
        });

        if (!errors.length && !program.length) {
            errors.push({ line: 1, message: "No instructions found \u2014 write at least one line of assembly." });
        }
        return { program, labels, dataVars, errors };
    }

    /* =============================================================
     * INTERPRETER — concretely runs the parsed program for a given x
     * ============================================================= */
    function runProgram(parsed, xValue) {
        const { program, labels, dataVars } = parsed;
        const memMap = buildMemMap(dataVars);
        const addrToName = {};
        Object.keys(memMap).forEach((name) => { addrToName[memMap[name]] = name; });

        const regs = zeroRegs();
        const mem = {};
        Object.keys(dataVars).forEach((k) => { mem[k] = dataVars[k]; });
        mem.x = xValue;
        if (!("y" in mem)) mem.y = undefined;

        let flag = 0; // sign of last CMP: 1 GT, -1 LT, 0 EQ
        let pcIndex = 0;
        const executed = [];
        let haltedDueToLimit = false;
        let haltedBySelfLoop = false;

        function regVal(t) { return regs[t.toUpperCase()]; }
        function immVal(t) { return parseInt(t.replace("#", ""), 10); }
        function operandVal(t) { return isReg(t) ? regVal(t) : immVal(t); }

        while (pcIndex >= 0 && pcIndex < program.length) {
            if (executed.length >= MAX_EXEC_STEPS) { haltedDueToLimit = true; break; }
            const ins = program[pcIndex];
            const before = { regs: Object.assign({}, regs), mem: Object.assign({}, mem), flag: flag };
            let nextIndex = pcIndex + 1;
            let branchTaken = false, branchTarget = null, memAddrTouched = null, loadedValue = null;

            switch (ins.op) {
                case "LDR": {
                    const dst = ins.args[0].toUpperCase();
                    const src = ins.args[1];
                    if (src.startsWith("=")) {
                        const sym = src.slice(1).trim();
                        if (memMap.hasOwnProperty(sym)) regs[dst] = memMap[sym];
                        else regs[dst] = parseInt(sym, 10);
                    } else {
                        const m = src.match(/^\[\s*(R[0-7])\s*(?:,\s*#(-?\d+)\s*)?\]$/i);
                        const addr = regVal(m[1]) + (m[2] ? parseInt(m[2], 10) : 0);
                        memAddrTouched = addr;
                        const name = addrToName[addr];
                        const val = name ? (mem[name] === undefined ? 0 : mem[name]) : 0;
                        loadedValue = val;
                        regs[dst] = val;
                    }
                    break;
                }
                case "STR": {
                    const src = regVal(ins.args[0]);
                    const m = ins.args[1].match(/^\[\s*(R[0-7])\s*(?:,\s*#(-?\d+)\s*)?\]$/i);
                    const addr = regVal(m[1]) + (m[2] ? parseInt(m[2], 10) : 0);
                    memAddrTouched = addr;
                    const name = addrToName[addr];
                    if (name) mem[name] = src;
                    break;
                }
                case "MOV": regs[ins.args[0].toUpperCase()] = regVal(ins.args[1]); break;
                case "MOVS": regs[ins.args[0].toUpperCase()] = immVal(ins.args[1]); break;
                case "ADD": case "ADDS": regs[ins.args[0].toUpperCase()] = operandVal(ins.args[1]) + operandVal(ins.args[2]); break;
                case "SUB": case "SUBS": regs[ins.args[0].toUpperCase()] = operandVal(ins.args[1]) - operandVal(ins.args[2]); break;
                case "MUL": case "MULS": regs[ins.args[0].toUpperCase()] = operandVal(ins.args[1]) * operandVal(ins.args[2]); break;
                case "SDIV": {
                    const divisor = operandVal(ins.args[2]);
                    regs[ins.args[0].toUpperCase()] = divisor === 0 ? 0 : Math.trunc(operandVal(ins.args[1]) / divisor);
                    break;
                }
                case "CMP": {
                    const diff = regVal(ins.args[0]) - operandVal(ins.args[1]);
                    flag = diff > 0 ? 1 : (diff < 0 ? -1 : 0);
                    break;
                }
                case "B": branchTaken = true; break;
                case "BEQ": branchTaken = flag === 0; break;
                case "BNE": branchTaken = flag !== 0; break;
                case "BGT": branchTaken = flag === 1; break;
                case "BLT": branchTaken = flag === -1; break;
                case "BGE": branchTaken = flag >= 0; break;
                case "BLE": branchTaken = flag <= 0; break;
            }

            if (BRANCH_OPS.includes(ins.op) && branchTaken) {
                branchTarget = labels[ins.args[0]];
                nextIndex = branchTarget;
            }

            executed.push({
                ins, before,
                after: { regs: Object.assign({}, regs), mem: Object.assign({}, mem), flag: flag },
                branchTaken, branchTarget, memAddrTouched, loadedValue,
                fallthroughIndex: pcIndex + 1
            });

            // Common embedded-ARM idiom: "here: B here" / "STOP: B STOP" is
            // an intentional infinite self-loop used to halt the CPU (there's
            // no OS to return to). Recognize it and end the run cleanly,
            // rather than burning the runaway-loop safety budget on it.
            if (nextIndex === pcIndex) { haltedBySelfLoop = true; break; }
            pcIndex = nextIndex;
        }

        return { executed, haltedDueToLimit, haltedBySelfLoop, finalRegs: regs, finalMem: mem, memMap };
    }

    /* =============================================================
     * EQUATION COMPILER — "x*2+1" -> assembly source, reusing the
     * exact same parseAssembly/runProgram engine as free-form asm.
     * ============================================================= */
    function EquationError(message) { this.message = message; }
    EquationError.prototype = Object.create(Error.prototype);

    function tokenizeEquation(src) {
        const tokens = [];
        let i = 0;
        while (i < src.length) {
            const ch = src[i];
            if (/\s/.test(ch)) { i++; continue; }
            if (/[0-9]/.test(ch)) {
                let j = i;
                while (j < src.length && /[0-9]/.test(src[j])) j++;
                tokens.push({ type: "num", value: parseInt(src.slice(i, j), 10) });
                i = j; continue;
            }
            if (/[a-zA-Z]/.test(ch)) {
                let j = i;
                while (j < src.length && /[a-zA-Z0-9]/.test(src[j])) j++;
                const word = src.slice(i, j);
                if (word.toLowerCase() !== "x") throw new EquationError("Only the variable \u201cx\u201d is supported (found \u201c" + word + "\u201d).");
                tokens.push({ type: "var" });
                i = j; continue;
            }
            if ("+-*/()".includes(ch)) { tokens.push({ type: ch }); i++; continue; }
            throw new EquationError("Unexpected character \u201c" + ch + "\u201d.");
        }
        return tokens;
    }

    function parseEquation(src) {
        const tokens = tokenizeEquation(src);
        let pos = 0;
        const peek = () => tokens[pos];
        const next = () => tokens[pos++];

        function parsePrimary() {
            const t = peek();
            if (!t) throw new EquationError("Equation ended unexpectedly.");
            if (t.type === "num") { next(); return { type: "num", value: t.value }; }
            if (t.type === "var") { next(); return { type: "var" }; }
            if (t.type === "(") {
                next();
                const inner = parseExpr();
                if (!peek() || peek().type !== ")") throw new EquationError("Missing closing parenthesis.");
                next();
                return inner;
            }
            throw new EquationError("Unexpected token in the equation.");
        }
        function parseUnary() {
            if (peek() && peek().type === "-") { next(); return { type: "neg", expr: parseUnary() }; }
            return parsePrimary();
        }
        function parseTerm() {
            let node = parseUnary();
            while (peek() && (peek().type === "*" || peek().type === "/")) {
                const op = next().type;
                node = { type: "binop", op, left: node, right: parseUnary() };
            }
            return node;
        }
        function parseExpr() {
            let node = parseTerm();
            while (peek() && (peek().type === "+" || peek().type === "-")) {
                const op = next().type;
                node = { type: "binop", op, left: node, right: parseTerm() };
            }
            return node;
        }

        if (!tokens.length) throw new EquationError("Type an equation using x, numbers, + - * / and parentheses.");
        const ast = parseExpr();
        if (pos !== tokens.length) throw new EquationError("Unexpected extra input after the equation.");
        return ast;
    }

    function compileEquation(src) {
        let ast;
        try { ast = parseEquation(src); } catch (e) { return { error: e.message }; }

        const free = ["R0", "R1", "R2", "R3", "R4", "R5"];
        const lines = [];
        function alloc() {
            if (!free.length) throw new EquationError("That equation is too complex to compile (ran out of registers).");
            return free.shift();
        }
        function release(r) { free.unshift(r); }

        function gen(node) {
            if (node.type === "num") { const r = alloc(); lines.push("MOVS " + r + ", #" + node.value); return r; }
            if (node.type === "var") { const r = alloc(); lines.push("LDR  R6, =x"); lines.push("LDR  " + r + ", [R6]"); return r; }
            if (node.type === "neg") {
                const r = gen(node.expr);
                const m1 = alloc();
                lines.push("MOVS " + m1 + ", #-1");
                lines.push("MULS " + r + ", " + r + ", " + m1);
                release(m1);
                return r;
            }
            if (node.type === "binop") {
                const l = gen(node.left);
                const rr = gen(node.right);
                const mnemonic = { "+": "ADDS", "-": "SUBS", "*": "MULS", "/": "SDIV" }[node.op];
                lines.push(mnemonic + " " + l + ", " + l + ", " + rr);
                release(rr);
                return l;
            }
        }

        let resultReg;
        try { resultReg = gen(ast); } catch (e) { return { error: e.message }; }
        lines.push("LDR  R6, =y");
        lines.push("STR  " + resultReg + ", [R6]");
        return { source: lines.join("\n") };
    }

    /* =============================================================
     * STEP GENERATOR — execution trace -> rich Fetch/Decode/Execute/
     * Store micro-steps the UI already knows how to render.
     * ============================================================= */
    function regsDiff(before, after) {
        const out = {};
        REG_LIST.forEach((r) => { if (after.regs[r] !== before.regs[r]) out[r] = after.regs[r]; });
        return out;
    }
    function memDiff(before, after) {
        const out = {};
        const keys = new Set(Object.keys(before.mem).concat(Object.keys(after.mem)));
        keys.forEach((k) => { if (after.mem[k] !== before.mem[k]) out[k] = after.mem[k]; });
        return out;
    }
    const OP_SYMBOL = { ADD: "+", ADDS: "+", SUB: "\u2212", SUBS: "\u2212", MUL: "\u00d7", MULS: "\u00d7", SDIV: "\u00f7" };
    const OP_VERB = { ADD: "adds", ADDS: "adds", SUB: "subtracts", SUBS: "subtracts", MUL: "multiplies", MULS: "multiplies", SDIV: "divides" };

    function buildStepsFromExecution(execResult, xValue) {
        const S = [];
        const executedOrder = [];
        const add = (o) => { S.push(o); if (o.inst >= 0 && o.stage === "FETCH") executedOrder.push(o.inst); };
        const addrToName = {};
        Object.keys(execResult.memMap).forEach((name) => { addrToName[execResult.memMap[name]] = name; });

        add({
            inst: -1, stage: "IDLE", pc: FLASH,
            desc: "System ready. Press <b>Assemble &amp; Run</b> to load this program, then <b>Step &rarr;</b> to walk it one pipeline stage at a time.",
            simple: "Nothing has run yet. Click Step (or Run) to start walking through the program you wrote.",
            blocks: [], wires: [], bubbles: [], regs: {}, mem: {}
        });

        execResult.executed.forEach((rec, execIdx) => {
            const ins = rec.ins;
            const addTagged = (o) => add(Object.assign({ execIndex: execIdx }, o));
            const i = ins.index;
            const provisionalPc = addrOf(rec.fallthroughIndex);
            const fetchOff = hexOff(i);
            const regDelta = regsDiff(rec.before, rec.after);
            const memDelta = memDiff(rec.before, rec.after);
            const mnemonicShort = ins.op;

            // ---- FETCH (identical shape for every instruction) ----
            addTagged({
                inst: i, stage: "FETCH", pc: provisionalPc,
                desc: "<b>Fetch &mdash; <code>" + ins.raw.replace(/\s+/g, " ") + "</code>:</b> read from <b>" + fmtAddr(addrOf(i)) + "</b>; PC advances to <b>" + fmtAddr(provisionalPc) + "</b>.",
                simple: "The CPU reads this instruction from your program: <code>" + ins.raw.trim() + "</code>.",
                blocks: ["blk-pc", "blk-ir"], wires: ["pc-ir"], bubbles: [{ x: 138, y: 367, text: fetchOff }], regs: {}, mem: {}
            });

            if (ins.op === "LDR" && ins.args[1].startsWith("=")) {
                const sym = ins.args[1].slice(1).trim();
                const isAddr = execResult.memMap.hasOwnProperty(sym);
                const symAddr = isAddr ? fmtAddr(execResult.memMap[sym]) : null;
                const dst = ins.args[0].toUpperCase();
                const val = rec.after.regs[dst];
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc, lit: true,
                    desc: "<b>Decode:</b> a literal-pool load. The " + (isAddr ? "address" : "constant") + " <b>" + (isAddr ? symAddr : val) + "</b> is fetched from a small table the assembler keeps nearby.",
                    simple: "The CPU looks up a stored constant instead of computing it on the fly.",
                    blocks: ["blk-ir", "blk-decoder", "blk-imm"], wires: ["ir-dec", "dec-imm"], immText: isAddr ? symAddr : String(val), bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc, lit: true,
                    desc: "<b>Execute:</b> the literal value <b>" + (isAddr ? symAddr : val) + "</b> is ready.",
                    simple: "That value is staged, ready to be written into " + dst + ".",
                    blocks: ["blk-imm"], wires: [], immText: isAddr ? symAddr : String(val),
                    bubbles: [{ x: 445, y: 545, text: (isAddr ? "=" + sym + " \u2192 " + symAddr : "=" + val), kind: isAddr ? "addr" : undefined }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc,
                    desc: "<b>Write-back:</b> <b>" + dst + " &larr; " + (isAddr ? symAddr : val) + "</b>.",
                    simple: dst + " now holds " + (isAddr ? "the address " + symAddr : val) + ".",
                    blocks: ["blk-imm", "blk-regfile"], wires: ["imm-wb"], immText: isAddr ? symAddr : String(val),
                    bubbles: [{ x: 472, y: 385, text: String(isAddr ? symAddr : val), kind: isAddr ? "addr" : undefined }], regs: regDelta, mem: {}
                });

            } else if (ins.op === "LDR") {
                const addr = rec.memAddrTouched;
                const memVar = addrToName[addr];
                const dst = ins.args[0].toUpperCase();
                const val = rec.loadedValue;
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc, memVar,
                    desc: "<b>Decode:</b> a memory load. Address <b>" + ins.args[1] + " = " + fmtAddr(addr) + "</b> is sent to the Memory Interface.",
                    simple: "The CPU figures out exactly which memory address to read from.",
                    blocks: ["blk-ir", "blk-decoder", "blk-regfile", "blk-memif"], wires: ["ir-dec", "dec-reg", "dec-mem"],
                    bubbles: [{ x: 560, y: 88, text: ins.args[1] + " = " + fmtAddr(addr), kind: "addr" }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc, memVar,
                    desc: "<b>Execute:</b> SRAM returns the stored word <b>" + val + "</b> from <b>" + fmtAddr(addr) + "</b>.",
                    simple: "The CPU visits that memory address and picks up the number stored there: " + val + ".",
                    blocks: ["blk-memif", "blk-ram"], wires: ["mem-ram", "ram-mem"],
                    bubbles: [{ x: 838, y: 168, text: fmtAddr(addr), kind: "addr" }, { x: 885, y: 408, text: String(val) }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc,
                    desc: "<b>Write-back:</b> <b>" + dst + " &larr; " + val + "</b>.",
                    simple: dst + " now holds " + val + ".",
                    blocks: ["blk-memif", "blk-regfile"], wires: ["mem-wb"], bubbles: [{ x: 660, y: 560, text: String(val) }], regs: regDelta, mem: {}
                });

            } else if (ins.op === "STR") {
                const addr = rec.memAddrTouched;
                const memVar = addrToName[addr];
                const val = rec.before.regs[ins.args[0].toUpperCase()];
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc, memVar,
                    desc: "<b>Decode:</b> a memory store. Destination <b>" + ins.args[1] + " = " + fmtAddr(addr) + "</b>, source <b>" + ins.args[0] + "</b>.",
                    simple: "The CPU figures out exactly where in memory to write.",
                    blocks: ["blk-ir", "blk-decoder", "blk-regfile", "blk-memif"], wires: ["ir-dec", "dec-reg", "dec-mem"],
                    bubbles: [{ x: 560, y: 88, text: ins.args[1] + " = " + fmtAddr(addr), kind: "addr" }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc, memVar,
                    desc: "<b>Execute:</b> data <b>" + ins.args[0] + " (" + val + ")</b> and address <b>" + fmtAddr(addr) + "</b> are driven to the Memory Interface.",
                    simple: "The CPU hands the value (" + val + ") and destination off to memory.",
                    blocks: ["blk-regfile", "blk-memif"], wires: ["reg-mem"],
                    bubbles: [{ x: 650, y: 150, text: String(val) }, { x: 838, y: 168, text: fmtAddr(addr), kind: "addr" }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc, memVar,
                    desc: "<b>Store:</b> <b>" + val + "</b> is written to <b>" + fmtAddr(addr) + "</b>" + (memVar ? " (variable " + memVar + ")" : "") + ".",
                    simple: "The value " + val + " is saved into memory" + (memVar ? " as " + memVar : "") + ".",
                    blocks: ["blk-memif", "blk-ram"], wires: ["mem-ram"],
                    bubbles: [{ x: 838, y: 168, text: fmtAddr(addr), kind: "addr" }, { x: 885, y: 272, text: String(val) }], regs: {}, mem: memDelta
                });

            } else if (ins.op === "MOV") {
                const dst = ins.args[0].toUpperCase();
                const val = rec.after.regs[dst];
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc,
                    desc: "<b>Decode:</b> a register-to-register move. Source <b>" + ins.args[1] + " (" + val + ")</b> is read.",
                    simple: "The CPU gets ready to copy a value straight across \u2014 no math involved.",
                    blocks: ["blk-ir", "blk-decoder", "blk-regfile"], wires: ["ir-dec", "dec-reg"], bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc,
                    desc: "<b>Execute:</b> <b>" + val + "</b> is ready to be copied \u2014 no ALU computation needed.",
                    simple: "The value " + val + " is staged and ready to move.",
                    blocks: ["blk-regfile"], wires: [], bubbles: [{ x: 472, y: 200, text: String(val) }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc,
                    desc: "<b>Write-back:</b> <b>" + dst + " &larr; " + val + "</b>.",
                    simple: dst + " now holds " + val + ".",
                    blocks: ["blk-regfile"], wires: [], bubbles: [{ x: 472, y: 385, text: String(val) }], regs: regDelta, mem: {}
                });

            } else if (ins.op === "MOVS") {
                const dst = ins.args[0].toUpperCase();
                const val = rec.after.regs[dst];
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc,
                    desc: "<b>Decode:</b> a move-immediate. The constant <b>#" + val + "</b> is baked directly into the instruction.",
                    simple: "This number is written right into the instruction \u2014 no memory trip needed.",
                    blocks: ["blk-ir", "blk-decoder", "blk-imm"], wires: ["ir-dec", "dec-imm"], immText: "#" + val, bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc,
                    desc: "<b>Execute:</b> the constant <b>" + val + "</b> is ready to be written.",
                    simple: "The number " + val + " is ready and waiting.",
                    blocks: ["blk-imm"], wires: [], immText: "#" + val, bubbles: [{ x: 560, y: 475, text: "#" + val }], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc,
                    desc: "<b>Write-back:</b> <b>" + dst + " &larr; " + val + "</b>.",
                    simple: dst + " now holds " + val + ".",
                    blocks: ["blk-imm", "blk-regfile"], wires: ["imm-wb"], immText: "#" + val, bubbles: [{ x: 472, y: 385, text: String(val) }], regs: regDelta, mem: {}
                });

            } else if (["ADD", "ADDS", "SUB", "SUBS", "MUL", "MULS", "SDIV"].includes(ins.op)) {
                const dst = ins.args[0].toUpperCase();
                const leftTok = ins.args[1], rightTok = ins.args[2];
                const leftVal = rec.before.regs[leftTok.toUpperCase()];
                const rightVal = isReg(rightTok) ? rec.before.regs[rightTok.toUpperCase()] : parseInt(rightTok.replace("#", ""), 10);
                const result = rec.after.regs[dst];
                const sym = OP_SYMBOL[ins.op];
                const immBlock = isReg(rightTok) ? [] : ["blk-imm"];
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc,
                    desc: "<b>Decode:</b> reads <b>" + leftTok + " (" + leftVal + ")</b> and <b>" + (isReg(rightTok) ? rightTok + " (" + rightVal + ")" : "#" + rightVal) + "</b> into the ALU's inputs.",
                    simple: "The CPU grabs both numbers it needs for the math.",
                    blocks: ["blk-ir", "blk-decoder", "blk-regfile"].concat(immBlock), wires: ["ir-dec", "dec-reg"].concat(isReg(rightTok) ? [] : ["dec-imm"]),
                    bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc,
                    desc: "<b>Execute:</b> the ALU computes <b>" + leftVal + " " + sym + " " + rightVal + " = " + result + "</b>.",
                    simple: "The ALU " + OP_VERB[ins.op] + " " + leftVal + " and " + rightVal + " to get " + result + ".",
                    blocks: ["blk-regfile", "blk-alu"], wires: ["reg-alu-a", "reg-alu-b"],
                    bubbles: [{ x: 548, y: 210, text: String(leftVal) }, { x: 558, y: 335, text: String(rightVal) }, { x: 748, y: 330, text: "= " + result }],
                    regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc,
                    desc: "<b>Write-back:</b> <b>" + dst + " &larr; " + result + "</b>.",
                    simple: dst + " now holds " + result + ".",
                    blocks: ["blk-alu", "blk-regfile"], wires: ["alu-wb"], bubbles: [{ x: 560, y: 540, text: String(result) }], regs: regDelta, mem: {}
                });

            } else if (ins.op === "CMP") {
                const leftTok = ins.args[0], rightTok = ins.args[1];
                const leftVal = rec.before.regs[leftTok.toUpperCase()];
                const rightVal = isReg(rightTok) ? rec.before.regs[rightTok.toUpperCase()] : parseInt(rightTok.replace("#", ""), 10);
                const diff = leftVal - rightVal;
                const state = diff > 0 ? "greater-than" : (diff < 0 ? "less-than" : "equal");
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc,
                    desc: "<b>Decode:</b> a comparison. Reads <b>" + leftTok + " (" + leftVal + ")</b> and <b>" + (isReg(rightTok) ? rightTok + " (" + rightVal + ")" : "#" + rightVal) + "</b> &mdash; <code>CMP</code> never writes a result register, only flags.",
                    simple: "The CPU grabs both numbers, ready to see how they compare.",
                    blocks: ["blk-ir", "blk-decoder", "blk-regfile"], wires: ["ir-dec", "dec-reg"], bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc,
                    desc: "<b>Execute:</b> the ALU computes <b>" + leftVal + " \u2212 " + rightVal + " = " + diff + "</b>, purely to set the condition flags.",
                    simple: "The ALU quietly checks the difference just to see the sign: " + state + ".",
                    blocks: ["blk-regfile", "blk-alu"], wires: ["reg-alu-a", "reg-alu-b"],
                    bubbles: [{ x: 548, y: 210, text: String(leftVal) }, { x: 558, y: 335, text: String(rightVal) }, { x: 748, y: 330, text: diff > 0 ? "> 0" : (diff < 0 ? "< 0" : "= 0") }],
                    regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: provisionalPc,
                    desc: "<b>Write-back:</b> no register changes &mdash; only the condition flags update. The result is <b>" + state + "</b>.",
                    simple: "Nothing is written to a register \u2014 the CPU just remembers: \u201c" + state + ".\u201d",
                    blocks: ["blk-alu"], wires: [], bubbles: [{ x: 560, y: 540, text: state }], regs: {}, mem: {}
                });

            } else if (BRANCH_OPS.includes(ins.op)) {
                const isUncond = ins.op === "B";
                const targetIdx = rec.branchTarget;
                addTagged({
                    inst: i, stage: "DECODE", pc: provisionalPc,
                    desc: isUncond
                        ? "<b>Decode:</b> an unconditional branch &mdash; there's no flag to check, this jump always happens."
                        : "<b>Decode:</b> a conditional branch. It will check the flag the last <code>CMP</code> set.",
                    simple: isUncond ? "This jump has no condition \u2014 it always happens." : "The CPU checks the note it made earlier about how two numbers compared.",
                    blocks: ["blk-ir", "blk-decoder"], wires: ["ir-dec"], bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "EXECUTE", pc: provisionalPc,
                    desc: isUncond
                        ? "<b>Execute:</b> target address <b>" + fmtAddr(addrOf(targetIdx)) + "</b> is ready."
                        : "<b>Execute:</b> the flag means this branch will <b>" + (rec.branchTaken ? "be taken" : "NOT be taken") + "</b>.",
                    simple: isUncond ? "The destination address is calculated and ready." : (rec.branchTaken ? "Condition met \u2014 yes, this jump is happening." : "Condition not met \u2014 no jump, just continue normally."),
                    blocks: ["blk-decoder"], wires: [], bubbles: [], regs: {}, mem: {}
                });
                addTagged({
                    inst: i, stage: "STORE", pc: rec.branchTaken ? addrOf(targetIdx) : provisionalPc,
                    desc: rec.branchTaken
                        ? "<b>Write-back:</b> branch <b>taken</b> &mdash; the PC's earlier guess is <b>corrected</b> to <b>" + fmtAddr(addrOf(targetIdx)) + "</b>."
                        : "<b>Write-back:</b> branch <b>not taken</b> &mdash; the PC's guess was already correct, execution falls through.",
                    simple: rec.branchTaken ? "The jump happens: the Program Counter redirects straight to the target." : "No jump needed \u2014 the CPU simply continues to the next instruction.",
                    blocks: rec.branchTaken ? ["blk-pc"] : [], wires: rec.branchTaken ? ["branch-pc"] : [],
                    bubbles: rec.branchTaken ? [{ x: 100, y: 230, text: "PC \u2192 " + fmtAddr(addrOf(targetIdx)) }] : [],
                    regs: {}, mem: {}
                });
            }
        });

        // Report whichever named variables the program actually wrote to —
        // not just y, since a program might use custom DCD variables instead.
        const writtenVars = new Set();
        S.forEach((s) => { Object.keys(s.mem).forEach((k) => writtenVars.add(k)); });
        const summaryParts = Array.from(writtenVars).map((name) => name + " = " + execResult.finalMem[name]);
        const summaryText = summaryParts.length ? summaryParts.join(", ") : null;

        let haltNote = "";
        if (execResult.haltedDueToLimit) {
            haltNote = " <b>Note:</b> execution was stopped after " + MAX_EXEC_STEPS + " instructions as a safety limit \u2014 check for an infinite loop.";
        } else if (execResult.haltedBySelfLoop) {
            haltNote = " It ended by reaching its own infinite loop \u2014 a common way real embedded programs halt, since there's no OS to return to.";
        }
        const lastRec = execResult.executed.length ? execResult.executed[execResult.executed.length - 1] : null;
        const finalPc = lastRec
            ? (lastRec.branchTaken ? addrOf(lastRec.branchTarget) : addrOf(lastRec.fallthroughIndex))
            : FLASH;
        const doneVerb = execResult.haltedDueToLimit ? "halted" : "complete";
        add({
            inst: -1, stage: "DONE", pc: finalPc,
            desc: "<b>Program " + doneVerb + ".</b> " + (summaryText ? summaryText + "." : "No memory variable was ever written to \u2014 did you mean to STR a result somewhere?") + haltNote,
            simple: (summaryText ? "All done! " + summaryParts.join(", ") + "." : "The program finished but never saved a result to memory \u2014 check your STR instruction.")
                + (execResult.haltedDueToLimit ? " It looked like it might loop forever, so I stopped it early." : (execResult.haltedBySelfLoop ? " It ended the way real embedded programs often do: looping on itself forever once the work was done." : "")),
            blocks: [], wires: [], bubbles: [], regs: {}, mem: {}
        });

        return { sequence: S, executedOrder: executedOrder };
    }

    /* =============================================================
     * PIPELINE SCHEDULE (straight-line programs only — no branches)
     * ============================================================= */
    // Builds a real pipeline schedule from the DYNAMIC execution trace
    // (not just the static program) — so loops and branches "just work",
    // since a loop's repeated instructions are simply repeated trace
    // entries. Any branch (taken or not) forces a 3-cycle stall before
    // the next instruction can enter Fetch, modeling the very real fact
    // that a CPU can't know what comes next until the branch resolves.
    // This is a simplification (real CPUs often predict not-taken and
    // only pay the penalty on a misprediction) but keeps the model
    // honest without needing branch-prediction/flush logic.
    function buildPipelineCyclesFromTrace(sequence, executed) {
        const map = {};
        sequence.forEach((s) => { if (s.execIndex !== undefined) map[s.execIndex + ":" + s.stage] = s; });

        const fetchCycle = [];
        for (let k = 0; k < executed.length; k++) {
            if (k === 0) {
                fetchCycle[k] = 0;
            } else {
                const prevIsBranch = BRANCH_OPS.includes(executed[k - 1].ins.op);
                fetchCycle[k] = fetchCycle[k - 1] + (prevIsBranch ? 4 : 1);
            }
        }
        const totalCycles = executed.length ? fetchCycle[executed.length - 1] + 4 : 4;

        const cycles = [];
        let lastPc = sequence.length ? sequence[0].pc : FLASH;
        for (let c = 0; c < totalCycles; c++) {
            const active = [];
            for (let k = 0; k < executed.length; k++) {
                const off = c - fetchCycle[k];
                let stage = null;
                if (off === 0) stage = "FETCH"; else if (off === 1) stage = "DECODE"; else if (off === 2) stage = "EXECUTE"; else if (off === 3) stage = "STORE";
                if (stage) {
                    const step = map[k + ":" + stage];
                    if (step) active.push({ execIndex: k, inst: executed[k].ins.index, stage, step });
                }
            }
            const fetchEntry = active.find((a) => a.stage === "FETCH");
            if (fetchEntry) lastPc = fetchEntry.step.pc;
            cycles.push({ cycle: c, active, pc: lastPc });
        }
        return cycles;
    }

    /* =============================================================
     * STATE
     * ============================================================= */
    const cpuState = {
        mode: "asm",            // "asm" or "eqn"
        program: [],
        labels: {},
        dataVars: {},
        memMap: { x: SRAM_BASE, y: SRAM_BASE + 4 }, // name -> address, for the currently loaded program
        initialMem: { x: DEFAULT_X, y: null },       // starting value of every named variable
        memory: { x: DEFAULT_X, y: null },
        sequence: [],
        executedOrder: [],
        stepIndex: 0,
        loaded: false,
        pipelineMode: false,
        pipelineEligible: true,  // false if the program contains any branch
        pipelineCycles: [],
        celebrated: false,
        haltedDueToLimit: false,
        haltedBySelfLoop: false
    };

    function deriveState(idx) {
        const regs = zeroRegs();
        const mem = Object.assign({}, cpuState.initialMem);
        for (let i = 0; i <= idx; i++) {
            Object.assign(regs, cpuState.sequence[i].regs);
            Object.assign(mem, cpuState.sequence[i].mem);
        }
        const justChanged = { regs: Object.keys(cpuState.sequence[idx].regs), mem: Object.keys(cpuState.sequence[idx].mem) };
        return { regs, mem, justChanged };
    }

    /* =============================================================
     * DOM CACHE
     * ============================================================= */
    const el = {};
    function cacheDom() {
        const ids = [
            "input-x", "input-speed", "tab-asm", "tab-eqn",
            "input-pipeline", "field-pipeline",
            "asm-panel", "asm-source", "asm-examples",
            "eqn-panel", "eqn-source", "eqn-preview",
            "error-panel",
            "btn-load", "btn-step", "btn-back", "btn-run", "btn-reset", "btn-theme",
            "diagram-wrap", "diagram", "bubbles",
            "prog-list", "ram-list", "reg-list",
            "blk-pc-val", "blk-ir-val", "blk-imm-val", "blk-alu-val",
            "blk-regs", "blk-ram-mini", "pc-badge-val", "pc-badge-dec",
            "status-desc", "simple-desc", "progress-fill", "meta-cycle", "meta-total",
            "chip-x", "chip-mode", "chip-y",
            "pipeline-grid-card", "pipe-grid", "confetti-layer",
            "plain-english-card", "plain-english-handle", "plain-english-reset", "btn-show-explain"
        ];
        ids.forEach((id) => { el[id] = document.getElementById(id); });
        el.stageChips = Array.from(document.querySelectorAll(".stage-chip"));
        el.zones = Array.from(document.querySelectorAll(".zone"));
        el.wires = {};
        document.querySelectorAll(".wire").forEach((w) => { el.wires[w.id.replace("wire-", "")] = w; });
        el.blocks = {};
        document.querySelectorAll(".cpu-block").forEach((b) => { el.blocks[b.id] = b; });
    }

    /* =============================================================
     * UI HELPERS
     * ============================================================= */
    function highlightBlocks(ids) { for (const k in el.blocks) el.blocks[k].classList.toggle("active", ids.includes(k)); }
    function highlightWires(ids) { for (const k in el.wires) el.wires[k].classList.toggle("active", ids.includes(k)); }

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

    function launchConfetti() {
        const layer = el["confetti-layer"];
        if (!layer) return;
        const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (reduceMotion) return;
        const colors = ["#22d3ee", "#a78bfa", "#34d399", "#f472b6", "#f59e0b"];
        for (let i = 0; i < 70; i++) {
            const piece = document.createElement("div");
            piece.className = "confetti-piece";
            piece.style.left = (Math.random() * 100) + "%";
            piece.style.background = colors[i % colors.length];
            piece.style.setProperty("--drift", (Math.random() * 220 - 110).toFixed(0) + "px");
            piece.style.setProperty("--spin", (Math.random() * 720 - 360).toFixed(0) + "deg");
            piece.style.animationDuration = (1.6 + Math.random() * 1.4).toFixed(2) + "s";
            piece.style.animationDelay = (Math.random() * 0.35).toFixed(2) + "s";
            piece.addEventListener("animationend", () => piece.remove());
            layer.appendChild(piece);
        }
    }

    // Program memory list — supports labels and variable-length programs.
    function renderProgram() {
        el["prog-list"].innerHTML = "";
        const labelAt = {};
        Object.keys(cpuState.labels).forEach((name) => { labelAt[cpuState.labels[name]] = name; });

        cpuState.program.forEach((ins) => {
            const tr = document.createElement("tr");
            tr.className = "prog-row";
            tr.dataset.index = ins.index;
            const labelPrefix = labelAt.hasOwnProperty(ins.index) ? '<span class="prog-label">' + labelAt[ins.index] + ":</span> " : "";
            tr.innerHTML =
                '<td class="addr">' + hexOff(ins.index) + ' <span class="addr-dec">(' + (ins.index * 4) + ')</span></td>' +
                '<td class="instr">' + labelPrefix + (ins.op + " " + ins.args.join(", ")).trim() + "</td>";
            el["prog-list"].appendChild(tr);
        });
    }

    function renderRegisters(regs, pc, irText, changed) {
        const rows = REG_LIST.map((r) => [r, regs[r]]).concat([["PC", pc], ["IR", irText]]);
        el["reg-list"].innerHTML = "";
        rows.forEach(([name, val]) => {
            const isReg = name.charAt(0) === "R" && name.length <= 2;
            const nonzero = isReg && val !== 0;
            const flash = isReg && changed.includes(name);
            const display = name === "IR" ? val : (name === "PC" ? fmtAddr(val) : val);
            const tr = document.createElement("tr");
            tr.className = "reg-row";
            tr.innerHTML = '<td class="rname">' + name + "</td>" +
                '<td class="val-cell ' + (nonzero ? "nonzero " : "") + (flash ? "changed" : "") + '">' + display + "</td>";
            el["reg-list"].appendChild(tr);
        });
    }

    function renderMemory(mem, changed, addrVar) {
        const rows = Object.keys(cpuState.memMap).map((name) => [fmtAddr(cpuState.memMap[name]), name, mem[name]]);
        el["ram-list"].innerHTML = "";
        rows.forEach(([addr, name, val]) => {
            const unknown = val === null || val === undefined;
            const flash = changed.includes(name);
            const addressed = name === addrVar;
            const valHtml = unknown ? '<span class="val-unknown">?</span>' : '<span class="' + (val !== 0 ? "nonzero " : "") + (flash ? "changed" : "") + '">' + val + "</span>";
            const tr = document.createElement("tr");
            tr.className = "ram-row" + (addressed ? " addressed" : "");
            tr.innerHTML = '<td class="addr">' + addr + "</td><td class=\"var\">" + name + "</td><td class=\"val-cell\">" + valHtml + "</td>";
            el["ram-list"].appendChild(tr);
        });
    }

    function renderRegfileMini(regs, changed) {
        el["blk-regs"].innerHTML = "";
        REG_LIST.forEach((r) => {
            const div = document.createElement("div");
            div.className = "r" + (changed.includes(r) ? " changed" : "");
            div.innerHTML = '<span class="k">' + r + '</span><span class="v">' + regs[r] + "</span>";
            el["blk-regs"].appendChild(div);
        });
    }

    function renderRamMini(mem, changed, addrVar) {
        el["blk-ram-mini"].innerHTML = "";
        Object.keys(cpuState.memMap).forEach((k) => {
            const v = mem[k];
            const div = document.createElement("div");
            div.className = "m" + (changed.includes(k) ? " changed" : "") + (k === addrVar ? " addressed" : "");
            div.innerHTML = '<span class="k">' + k + '</span><span class="v">' + ((v === null || v === undefined) ? "?" : v) + "</span>";
            el["blk-ram-mini"].appendChild(div);
        });
    }

    function showErrors(errors) {
        if (!el["error-panel"]) return;
        if (!errors || !errors.length) { el["error-panel"].style.display = "none"; el["error-panel"].innerHTML = ""; return; }
        el["error-panel"].style.display = "";
        el["error-panel"].innerHTML = errors.map((e) =>
            '<div class="error-line">Line ' + e.line + ": " + e.message + "</div>"
        ).join("");
    }

    /* =============================================================
     * MASTER RENDER
     * ============================================================= */
    function render() {
        if (cpuState.pipelineMode) renderPipelineUI();
        else updateUI();
    }

    function updateUI() {
        const idx = cpuState.stepIndex;
        const step = cpuState.sequence[idx];
        const { regs, mem, justChanged } = deriveState(idx);
        const stageKey = step.stage.toLowerCase();
        const irText = step.inst >= 0 ? (cpuState.program[step.inst].op + " " + cpuState.program[step.inst].args.join(", ")).trim() : "\u2014";

        el["diagram"].dataset.stage = ["fetch", "decode", "execute", "store"].includes(stageKey) ? stageKey : "idle";
        el.zones.forEach((z) => z.classList.toggle("active", z.dataset.stage === step.stage));
        highlightBlocks(step.blocks);
        highlightWires(step.wires);
        renderBubbles(step.bubbles);

        el["blk-pc-val"].textContent = fmtAddr(step.pc);
        setPcBadge(step.pc);
        el["blk-ir-val"].innerHTML = step.inst >= 0 ? cpuState.program[step.inst].op : "&mdash;";
        el["blk-imm-val"].textContent = step.immText || "\u2014";
        el["blk-alu-val"].textContent = regs.R2 !== 0 && step.blocks.includes("blk-alu") ? String(regs.R2) : (step.blocks.includes("blk-alu") ? "\u00b1" : "\u2014");
        renderRegfileMini(regs, justChanged.regs);
        renderRamMini(mem, justChanged.mem, step.memVar);

        const executedSet = new Set(cpuState.executedOrder);
        Array.from(el["prog-list"].children).forEach((tr) => {
            const i = Number(tr.dataset.index);
            tr.classList.toggle("active", i === step.inst);
            tr.classList.toggle("skipped", step.stage === "DONE" && !executedSet.has(i));
        });
        renderRegisters(regs, step.pc, irText, justChanged.regs);
        renderMemory(mem, justChanged.mem, step.memVar);

        el["status-desc"].innerHTML = step.desc;
        if (el["simple-desc"]) el["simple-desc"].textContent = step.simple || "";
        el.stageChips.forEach((c) => c.classList.toggle("active", c.dataset.stage === step.stage));

        el["chip-x"].textContent = "x = " + cpuState.memory.x;
        el["chip-y"].textContent = "y = " + (mem.y === null || mem.y === undefined ? "?" : mem.y);

        let fetchCount = 0;
        for (let k = 0; k <= idx; k++) if (cpuState.sequence[k].stage === "FETCH") fetchCount++;
        el["meta-cycle"].textContent = fetchCount;
        el["meta-total"].textContent = cpuState.executedOrder.length;
        const pct = (idx / (cpuState.sequence.length - 1)) * 100;
        el["progress-fill"].style.width = pct + "%";

        const running = isRunning();
        const atEnd = idx >= cpuState.sequence.length - 1;
        el["btn-step"].disabled = running || atEnd;
        el["btn-back"].disabled = running || idx <= 0;
        if (el["btn-run"]) el["btn-run"].disabled = !running && atEnd;
        if (el["input-x"]) el["input-x"].disabled = running;

        if (step.stage === "DONE" && !cpuState.celebrated) {
            cpuState.celebrated = true;
            launchConfetti();
        }
    }

    function buildPipeGridDOM() {
        const container = el["pipe-grid"];
        if (!container) return;
        container.innerHTML = "";
        const cycles = cpuState.pipelineCycles;
        const total = cycles.length;

        const header = document.createElement("div");
        header.className = "pipe-row pipe-header";
        const headerLabel = document.createElement("div");
        headerLabel.className = "pipe-label";
        headerLabel.textContent = "Cycle";
        header.appendChild(headerLabel);
        const headerCells = document.createElement("div");
        headerCells.className = "pipe-cells";
        for (let c = 0; c < total; c++) {
            const cell = document.createElement("div");
            cell.className = "pipe-cell";
            cell.textContent = String(c + 1);
            headerCells.appendChild(cell);
        }
        header.appendChild(headerCells);
        container.appendChild(header);

        // Discover every dynamic execution (one row each) in the order it
        // first appears — a loop simply produces multiple rows for the
        // same static instruction, exactly like a real pipeline diagram.
        const execRows = [];
        const rowIndexByExec = {};
        cycles.forEach((cyc, c) => {
            cyc.active.forEach((a) => {
                if (!rowIndexByExec.hasOwnProperty(a.execIndex)) {
                    rowIndexByExec[a.execIndex] = execRows.length;
                    execRows.push({ execIndex: a.execIndex, inst: a.inst, stageAtCycle: {} });
                }
                execRows[rowIndexByExec[a.execIndex]].stageAtCycle[c] = a.stage;
            });
        });

        execRows.forEach((row) => {
            const rowEl = document.createElement("div");
            rowEl.className = "pipe-row";
            const label = document.createElement("div");
            label.className = "pipe-label";
            label.textContent = "#" + row.execIndex + " " + cpuState.program[row.inst].op + " (" + hexOff(row.inst) + ")";
            rowEl.appendChild(label);
            const cellsWrap = document.createElement("div");
            cellsWrap.className = "pipe-cells";
            for (let c = 0; c < total; c++) {
                const cell = document.createElement("div");
                cell.className = "pipe-cell";
                cell.dataset.cycle = String(c);
                const stage = row.stageAtCycle[c];
                if (stage) cell.classList.add(stage.toLowerCase());
                cellsWrap.appendChild(cell);
            }
            rowEl.appendChild(cellsWrap);
            container.appendChild(rowEl);
        });
        container.dataset.built = "1";
    }

    function renderPipeGrid(currentCycle) {
        const container = el["pipe-grid"];
        if (!container) return;
        if (!container.dataset.built) buildPipeGridDOM();
        container.querySelectorAll(".pipe-cell[data-cycle]").forEach((cell) => {
            cell.classList.toggle("current-col", Number(cell.dataset.cycle) === currentCycle);
        });
    }

    function renderPipelineUI() {
        const idx = cpuState.stepIndex;
        const cyc = cpuState.pipelineCycles[idx];
        const active = cyc.active;

        const regs = zeroRegs();
        const mem = Object.assign({}, cpuState.initialMem);
        for (let c = 0; c <= idx; c++) {
            cpuState.pipelineCycles[c].active.forEach((a) => {
                if (a.stage === "STORE") { Object.assign(regs, a.step.regs); Object.assign(mem, a.step.mem); }
            });
        }
        const justChangedRegs = [], justChangedMem = [];
        active.forEach((a) => { if (a.stage === "STORE") { justChangedRegs.push(...Object.keys(a.step.regs)); justChangedMem.push(...Object.keys(a.step.mem)); } });

        const activeStages = active.map((a) => a.stage.toLowerCase());
        el["diagram"].dataset.stage = activeStages.length ? activeStages[0] : "idle";
        el.zones.forEach((z) => z.classList.toggle("active", activeStages.includes(String(z.dataset.stage).toLowerCase())));

        const unionBlocks = [], unionWires = [], unionBubbles = [];
        active.forEach((a) => { unionBlocks.push(...a.step.blocks); unionWires.push(...a.step.wires); unionBubbles.push(...a.step.bubbles); });
        highlightBlocks(unionBlocks);
        highlightWires(unionWires);
        renderBubbles(unionBubbles);

        const fetchEntry = active.find((a) => a.stage === "FETCH");
        const decodeEntry = active.find((a) => a.stage === "DECODE");
        const executeEntry = active.find((a) => a.stage === "EXECUTE");

        el["blk-pc-val"].textContent = fmtAddr(cyc.pc);
        setPcBadge(cyc.pc);
        el["blk-ir-val"].innerHTML = fetchEntry ? cpuState.program[fetchEntry.inst].op : "&mdash;";
        el["blk-imm-val"].textContent = (decodeEntry && decodeEntry.step.immText) ? decodeEntry.step.immText : "\u2014";
        el["blk-alu-val"].textContent = executeEntry ? "\u00b1" : "\u2014";
        renderRegfileMini(regs, justChangedRegs);
        renderRamMini(mem, justChangedMem, undefined);

        Array.from(el["prog-list"].children).forEach((tr) => {
            const i = Number(tr.dataset.index);
            const entry = active.find((a) => a.inst === i);
            tr.classList.remove("active", "skipped", "stage-fetch", "stage-decode", "stage-execute", "stage-store");
            if (entry) tr.classList.add("active", "stage-" + entry.stage.toLowerCase());
        });
        const fetchText = fetchEntry ? (cpuState.program[fetchEntry.inst].op + " " + cpuState.program[fetchEntry.inst].args.join(", ")).trim() : "\u2014";
        renderRegisters(regs, cyc.pc, fetchText, justChangedRegs);
        renderMemory(mem, justChangedMem, undefined);

        const verbs = { FETCH: "Fetching", DECODE: "Decoding", EXECUTE: "Executing", STORE: "Storing" };
        const simpleVerbs = { FETCH: "fetched", DECODE: "decoded", EXECUTE: "executed", STORE: "stored" };
        if (active.length) {
            const clauses = active.map((a) => verbs[a.stage] + " instr #" + a.inst + " (" + cpuState.program[a.inst].op + ")");
            el["status-desc"].innerHTML = "<b>Cycle " + (idx + 1) + " of " + cpuState.pipelineCycles.length + ":</b> " + clauses.join(" &middot; ") + ".";
            if (el["simple-desc"]) {
                const simpleClauses = active.map((a) => "#" + a.inst + " is being " + simpleVerbs[a.stage]);
                el["simple-desc"].textContent = active.length > 1
                    ? "Right now, " + active.length + " instructions are moving through the CPU at once: " + simpleClauses.join(", ") + "."
                    : simpleClauses[0] + ".";
            }
        } else {
            el["status-desc"].innerHTML = "<b>Cycle " + (idx + 1) + ":</b> pipeline idle this cycle.";
            if (el["simple-desc"]) el["simple-desc"].textContent = "Nothing active this exact cycle.";
        }
        el.stageChips.forEach((c) => c.classList.toggle("active", activeStages.includes(String(c.dataset.stage).toLowerCase())));

        el["chip-x"].textContent = "x = " + cpuState.memory.x;
        el["chip-y"].textContent = "y = " + (mem.y === null ? "?" : mem.y);
        el["meta-cycle"].textContent = idx + 1;
        el["meta-total"].textContent = cpuState.pipelineCycles.length;
        const total = cpuState.pipelineCycles.length;
        el["progress-fill"].style.width = (total > 1 ? (idx / (total - 1)) * 100 : 100) + "%";

        const running = isRunning();
        const atEnd = idx >= cpuState.pipelineCycles.length - 1;
        el["btn-step"].disabled = running || atEnd;
        el["btn-back"].disabled = running || idx <= 0;
        if (el["btn-run"]) el["btn-run"].disabled = !running && atEnd;
        if (el["input-x"]) el["input-x"].disabled = running;

        renderPipeGrid(idx);

        if (atEnd && !cpuState.celebrated) { cpuState.celebrated = true; launchConfetti(); }
    }

    /* =============================================================
     * CONTROL FLOW
     * ============================================================= */
    function readX() {
        let v = parseInt(el["input-x"].value, 10);
        if (Number.isNaN(v)) v = DEFAULT_X;
        return Math.max(-999, Math.min(999, v));
    }

    function currentSourceText() {
        return cpuState.mode === "eqn" ? (el["eqn-source"] ? el["eqn-source"].value : "") : (el["asm-source"] ? el["asm-source"].value : "");
    }

    // Resolves the current mode's input into runnable assembly text, or
    // an error. Equation mode compiles first, then reuses the same parser.
    function resolveAssembly() {
        if (cpuState.mode === "eqn") {
            const eqText = el["eqn-source"] ? el["eqn-source"].value.trim() : "";
            if (!eqText) return { errors: [{ line: 1, message: "Type an equation using x, numbers, + - * / and parentheses." }] };
            const compiled = compileEquation(eqText);
            if (compiled.error) return { errors: [{ line: 1, message: compiled.error }] };
            if (el["eqn-preview"]) el["eqn-preview"].textContent = compiled.source;
            return { source: compiled.source };
        }
        return { source: el["asm-source"] ? el["asm-source"].value : "" };
    }

    function renderUnloaded() {
        stopRun(true);
        cpuState.loaded = false;
        cpuState.sequence = [];
        cpuState.pipelineCycles = [];
        cpuState.executedOrder = [];
        cpuState.stepIndex = 0;
        cpuState.dataVars = {};
        cpuState.memMap = { x: SRAM_BASE, y: SRAM_BASE + 4 };
        if (el["pipeline-grid-card"]) el["pipeline-grid-card"].style.display = "none";
        showErrors(null);
        const x = readX();
        cpuState.initialMem = { x, y: null };

        el["diagram"].dataset.stage = "idle";
        highlightBlocks([]); highlightWires([]); renderBubbles([]);
        el.zones.forEach((z) => z.classList.remove("active"));
        el.stageChips.forEach((c) => c.classList.remove("active"));

        el["blk-pc-val"].textContent = fmtAddr(FLASH);
        setPcBadge(FLASH);
        el["blk-ir-val"].innerHTML = "&mdash;";
        el["blk-imm-val"].textContent = "\u2014";
        el["blk-alu-val"].textContent = "\u2014";
        renderRegfileMini(zeroRegs(), []);
        renderRamMini({ x, y: null }, []);

        el["prog-list"].innerHTML = '<tr><td colspan="2" class="prog-empty">Press \u201CAssemble &amp; Run\u201D to load your program</td></tr>';
        renderRegisters(zeroRegs(), FLASH, "\u2014", []);
        renderMemory({ x, y: null }, []);

        el["status-desc"].innerHTML = 'No program loaded. Write ' + (cpuState.mode === "eqn" ? "an equation" : "a program") + ' and press <b>Assemble &amp; Run</b>.';
        if (el["simple-desc"]) el["simple-desc"].textContent = "I'll explain what's happening here in plain English, one small step at a time, as you click Step or Run.";
        el["chip-x"].textContent = "x = " + x;
        el["chip-y"].textContent = "y = ?";
        if (el["chip-mode"]) el["chip-mode"].textContent = cpuState.mode === "eqn" ? "f(x)" : "asm";
        el["meta-cycle"].textContent = 0;
        el["meta-total"].textContent = 0;
        el["progress-fill"].style.width = "0%";

        el["btn-step"].disabled = true;
        el["btn-back"].disabled = true;
        el["btn-run"].disabled = true;
    }

    function computeInitialMem(dataVars, xValue) {
        const mem = {};
        Object.keys(dataVars).forEach((k) => { mem[k] = dataVars[k]; });
        mem.x = xValue;
        if (!("y" in mem)) mem.y = null;
        return mem;
    }

    function loadProgram() {
        stopRun(true);
        const resolved = resolveAssembly();
        if (resolved.errors) { renderUnloaded(); showErrors(resolved.errors); return; }

        const parsed = parseAssembly(resolved.source);
        if (parsed.errors.length) { renderUnloaded(); showErrors(parsed.errors); return; }
        showErrors(null);

        cpuState.celebrated = false;
        cpuState.memory.x = readX();
        cpuState.memory.y = null;
        cpuState.stepIndex = 0;
        cpuState.loaded = true;
        cpuState.program = parsed.program;
        cpuState.labels = parsed.labels;
        cpuState.dataVars = parsed.dataVars;
        cpuState.memMap = buildMemMap(parsed.dataVars);
        cpuState.initialMem = computeInitialMem(parsed.dataVars, cpuState.memory.x);
        el["input-x"].value = cpuState.memory.x;

        const execResult = runProgram(parsed, cpuState.memory.x);
        cpuState.haltedDueToLimit = execResult.haltedDueToLimit;
        cpuState.haltedBySelfLoop = execResult.haltedBySelfLoop;
        const built = buildStepsFromExecution(execResult, cpuState.memory.x);
        cpuState.sequence = built.sequence;
        cpuState.executedOrder = built.executedOrder;

        cpuState.pipelineEligible = execResult.executed.length > 0 && execResult.executed.length <= PIPELINE_MAX_DYNAMIC;
        if (el["field-pipeline"]) el["field-pipeline"].classList.toggle("disabled", !cpuState.pipelineEligible);
        if (el["input-pipeline"]) el["input-pipeline"].disabled = !cpuState.pipelineEligible;
        if (!cpuState.pipelineEligible && cpuState.pipelineMode) {
            cpuState.pipelineMode = false;
            if (el["input-pipeline"]) el["input-pipeline"].checked = false;
        }

        if (cpuState.pipelineMode && cpuState.pipelineEligible) {
            cpuState.pipelineCycles = buildPipelineCyclesFromTrace(cpuState.sequence, execResult.executed);
            if (el["pipe-grid"]) el["pipe-grid"].dataset.built = "";
            if (el["pipeline-grid-card"]) el["pipeline-grid-card"].style.display = "";
        } else {
            cpuState.pipelineCycles = [];
            if (el["pipeline-grid-card"]) el["pipeline-grid-card"].style.display = "none";
        }

        if (el["chip-mode"]) el["chip-mode"].textContent = cpuState.mode === "eqn" ? "f(x)" : "asm";
        renderProgram();
        render();
    }

    function resetSimulation() {
        stopRun(true);
        if (!cpuState.loaded) { renderUnloaded(); return; }
        cpuState.celebrated = false;
        cpuState.memory.y = null;
        cpuState.stepIndex = 0;

        const parsed = { program: cpuState.program, labels: cpuState.labels, dataVars: cpuState.dataVars, errors: [] };
        cpuState.initialMem = computeInitialMem(cpuState.dataVars, cpuState.memory.x);
        const execResult = runProgram(parsed, cpuState.memory.x);
        cpuState.haltedDueToLimit = execResult.haltedDueToLimit;
        cpuState.haltedBySelfLoop = execResult.haltedBySelfLoop;
        const built = buildStepsFromExecution(execResult, cpuState.memory.x);
        cpuState.sequence = built.sequence;
        cpuState.executedOrder = built.executedOrder;

        if (cpuState.pipelineMode && cpuState.pipelineEligible) {
            cpuState.pipelineCycles = buildPipelineCyclesFromTrace(cpuState.sequence, execResult.executed);
            if (el["pipe-grid"]) el["pipe-grid"].dataset.built = "";
        }
        render();
    }

    function currentRunLength() { return cpuState.pipelineMode ? cpuState.pipelineCycles.length : cpuState.sequence.length; }

    function stepSimulation() {
        if (!cpuState.loaded) return false;
        if (cpuState.stepIndex >= currentRunLength() - 1) return false;
        cpuState.stepIndex++; render(); return true;
    }
    function stepBack() {
        if (!cpuState.loaded) return false;
        if (cpuState.stepIndex <= 0) return false;
        cpuState.stepIndex--; render(); return true;
    }
    function doStep() { stepSimulation(); }
    function doStepBack() { stepBack(); }

    /* =============================================================
     * AUTO-RUN
     * ============================================================= */
    const DEFAULT_RUN_INTERVAL_MS = 900;
    let runTimer = null;
    function isRunning() { return runTimer !== null; }
    function currentRunDelay() {
        const v = el["input-speed"] ? parseInt(el["input-speed"].value, 10) : NaN;
        return Number.isNaN(v) ? DEFAULT_RUN_INTERVAL_MS : v;
    }
    function setRunButtonState(running) {
        if (!el["btn-run"]) return;
        el["btn-run"].textContent = running ? "\u23f8 Pause" : "\u25b6 Run";
        el["btn-run"].classList.toggle("btn-running", running);
    }
    function runTick() { const advanced = stepSimulation(); if (!advanced) stopRun(); }
    function startRun() {
        if (!cpuState.loaded || isRunning()) return;
        if (cpuState.stepIndex >= currentRunLength() - 1) return;
        runTimer = setInterval(runTick, currentRunDelay());
        setRunButtonState(true);
        render();
    }
    function applySpeedChange() {
        if (!isRunning()) return;
        clearInterval(runTimer);
        runTimer = setInterval(runTick, currentRunDelay());
    }
    function stopRun(skipRender) {
        if (runTimer !== null) { clearInterval(runTimer); runTimer = null; }
        setRunButtonState(false);
        if (cpuState.loaded && !skipRender) render();
    }
    function toggleRun() { if (isRunning()) stopRun(); else startRun(); }

    /* =============================================================
     * THEME
     * ============================================================= */
    const THEME_KEY = "cpu-viz-theme";
    function applyTheme(theme) {
        document.documentElement.setAttribute("data-theme", theme);
        if (el["btn-theme"]) {
            el["btn-theme"].textContent = theme === "light" ? "\u2600\ufe0f Light" : "\ud83c\udf19 Dark";
            el["btn-theme"].title = theme === "light" ? "Switch to dark mode" : "Switch to light mode";
        }
    }
    function initTheme() {
        let theme = "dark";
        try {
            const saved = window.localStorage.getItem(THEME_KEY);
            if (saved === "light" || saved === "dark") theme = saved;
            else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) theme = "light";
        } catch (e) { /* ignore */ }
        applyTheme(theme);
    }
    function toggleTheme() {
        const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
        const next = current === "light" ? "dark" : "light";
        applyTheme(next);
        try { window.localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
    }

    /* =============================================================
     * DIAGRAM SCALING
     * ============================================================= */
    function fitDiagram() {
        const wrap = el["diagram-wrap"];
        const diagram = el["diagram"];
        if (!wrap || !diagram) return;
        const wScale = wrap.clientWidth / 1010;
        const hScale = wrap.clientHeight > 80 ? wrap.clientHeight / 615 : 1;
        const scale = Math.max(0.4, Math.min(1.4, wScale, hScale));
        diagram.style.transform = "scale(" + scale + ")";
    }

    /* =============================================================
     * DRAGGABLE PANEL — "In Plain English" can be moved anywhere
     * ============================================================= */
    const DRAG_POS_KEY = "cpu-viz-plain-english-pos";
    let dragState = null;
    let defaultPanelRect = null;

    function pxClamp(val, min, max) { return Math.max(min, Math.min(max, val)); }

    function applyPanelPosition(left, top) {
        const panel = el["plain-english-card"];
        if (!panel) return;
        const w = panel.offsetWidth, h = panel.offsetHeight;
        const clampedLeft = pxClamp(left, 8, Math.max(8, window.innerWidth - w - 8));
        const clampedTop = pxClamp(top, 8, Math.max(8, window.innerHeight - h - 8));
        panel.style.left = clampedLeft + "px";
        panel.style.top = clampedTop + "px";
    }

    function pointerPos(e) {
        if (e.touches && e.touches.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
        return { x: e.clientX, y: e.clientY };
    }

    function initDraggablePanel() {
        const panel = el["plain-english-card"];
        const handle = el["plain-english-handle"];
        const resetBtn = el["plain-english-reset"];
        if (!panel || !handle) return;

        // Freeze its current in-flow position as the fixed-position
        // starting point, so un-docking it doesn't visually jump.
        // Guard against a degenerate (zero-size) rect — e.g. if this ever
        // runs before layout has settled — with a safe fallback so the
        // panel can never end up invisible.
        const rect = panel.getBoundingClientRect();
        const valid = rect.width > 20 && rect.height > 10;
        defaultPanelRect = valid
            ? { left: rect.left, top: rect.top, width: rect.width }
            : { left: 16, top: 90, width: 300 };

        panel.style.position = "fixed";
        panel.style.width = defaultPanelRect.width + "px";
        panel.style.maxHeight = "min(60vh, 420px)";
        panel.style.overflowY = "auto";
        applyPanelPosition(defaultPanelRect.left, defaultPanelRect.top);

        // Deliberately NOT restoring a saved position from localStorage on
        // load. A stale position (from a since-resized window, or a bad
        // drag) could strand the panel somewhere invisible with no way
        // back in — since the only way to reach the reset button is to
        // already be able to see the panel. Every page load starts fresh
        // and visible; dragging still works freely within the session.

        function onDragStart(e) {
            if (e.target === resetBtn) return; // let the reset button's own click fire
            const p = pointerPos(e);
            const r = panel.getBoundingClientRect();
            dragState = { startX: p.x, startY: p.y, origLeft: r.left, origTop: r.top };
            panel.classList.add("dragging");
            document.addEventListener("mousemove", onDragMove);
            document.addEventListener("mouseup", onDragEnd);
            document.addEventListener("touchmove", onDragMove, { passive: false });
            document.addEventListener("touchend", onDragEnd);
            e.preventDefault();
        }

        function onDragMove(e) {
            if (!dragState) return;
            const p = pointerPos(e);
            applyPanelPosition(dragState.origLeft + (p.x - dragState.startX), dragState.origTop + (p.y - dragState.startY));
            if (e.cancelable) e.preventDefault();
        }

        function onDragEnd() {
            if (!dragState) return;
            dragState = null;
            panel.classList.remove("dragging");
            document.removeEventListener("mousemove", onDragMove);
            document.removeEventListener("mouseup", onDragEnd);
            document.removeEventListener("touchmove", onDragMove);
            document.removeEventListener("touchend", onDragEnd);
        }

        handle.addEventListener("mousedown", onDragStart);
        handle.addEventListener("touchstart", onDragStart, { passive: false });

        if (resetBtn) resetBtn.addEventListener("click", bringExplainPanelBack);
        if (el["btn-show-explain"]) el["btn-show-explain"].addEventListener("click", bringExplainPanelBack);

        window.addEventListener("resize", () => {
            const r = panel.getBoundingClientRect();
            applyPanelPosition(r.left, r.top);
        });
    }

    // Always-available recovery: forces the panel visible at a known-good
    // spot, regardless of whatever state it's currently in. This is the
    // ONLY way back if the panel was ever dragged somewhere problematic,
    // so it deliberately does NOT live on the panel itself.
    function bringExplainPanelBack() {
        const panel = el["plain-english-card"];
        if (!panel || !defaultPanelRect) return;
        panel.style.display = "";
        applyPanelPosition(defaultPanelRect.left, defaultPanelRect.top);
        try { window.localStorage.removeItem(DRAG_POS_KEY); } catch (e) { /* ignore */ }
    }

    /* =============================================================
     * MODE SWITCHING
     * ============================================================= */
    function setMode(mode) {
        if (cpuState.mode === mode) return;
        cpuState.mode = mode;
        el["tab-asm"].classList.toggle("active", mode === "asm");
        el["tab-asm"].setAttribute("aria-selected", String(mode === "asm"));
        el["tab-eqn"].classList.toggle("active", mode === "eqn");
        el["tab-eqn"].setAttribute("aria-selected", String(mode === "eqn"));
        if (el["asm-panel"]) el["asm-panel"].style.display = mode === "asm" ? "" : "none";
        if (el["eqn-panel"]) el["eqn-panel"].style.display = mode === "eqn" ? "" : "none";
        showErrors(null);
        if (cpuState.loaded) loadProgram(); else renderUnloaded();
    }

    function onPipelineToggle() {
        cpuState.pipelineMode = !!el["input-pipeline"].checked;
        if (cpuState.loaded) loadProgram(); else renderUnloaded();
    }

    function loadExample(key) {
        if (!EXAMPLES[key] || !el["asm-source"]) return;
        el["asm-source"].value = EXAMPLES[key];
        if (cpuState.mode === "asm") loadProgram();
    }

    /* =============================================================
     * EVENT WIRING
     * ============================================================= */
    function bindEvents() {
        el["btn-load"].addEventListener("click", loadProgram);
        el["btn-reset"].addEventListener("click", resetSimulation);
        el["btn-step"].addEventListener("click", doStep);
        el["btn-back"].addEventListener("click", doStepBack);
        el["btn-run"].addEventListener("click", toggleRun);
        el["btn-theme"].addEventListener("click", toggleTheme);
        el["input-speed"].addEventListener("change", applySpeedChange);

        el["tab-asm"].addEventListener("click", () => setMode("asm"));
        el["tab-eqn"].addEventListener("click", () => setMode("eqn"));
        if (el["input-pipeline"]) el["input-pipeline"].addEventListener("change", onPipelineToggle);
        if (el["asm-examples"]) el["asm-examples"].addEventListener("change", (e) => {
            if (e.target.value) loadExample(e.target.value);
            e.target.value = "";
        });

        el["input-x"].addEventListener("change", () => { if (cpuState.loaded) loadProgram(); else renderUnloaded(); });

        document.addEventListener("keydown", (e) => {
            if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA") return;
            if (e.key === "ArrowRight") { e.preventDefault(); if (!isRunning()) doStep(); }
            else if (e.key === "ArrowLeft") { e.preventDefault(); if (!isRunning()) doStepBack(); }
            else if (e.key === " ") { e.preventDefault(); toggleRun(); }
        });

        window.addEventListener("resize", fitDiagram);
    }

    /* =============================================================
     * BOOT
     * ============================================================= */
    function init() {
        try {
            cacheDom();
            initTheme();
            if (el["asm-source"] && !el["asm-source"].value.trim()) el["asm-source"].value = EXAMPLES.arith;
            bindEvents();
            renderUnloaded();
            fitDiagram();
            initDraggablePanel();
        } catch (err) {
            const s = document.getElementById("status-desc");
            if (s) s.innerHTML = '<b style="color:#f87171">Startup error:</b> ' + (err && err.message ? err.message : String(err));
            console.error("CPU visualizer init failed:", err);
        }
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
})();
