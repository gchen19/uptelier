// Syntax colouring, the part without a DOM: text + file name -> a flat list of
// [className | '', text] pieces that joined together are exactly the input.
//
// One small hand-written scanner driven by a table per language. It colours what
// helps reading (comments, strings, numbers, keywords, types, directives, names)
// and makes no attempt to parse: an unusual construct loses a colour, never text.
//
// Classes: c comment, s string, n number, k keyword, t type, p directive/macro,
//          f name being defined or called, v variable/attribute, o section,
//          a added, d deleted, h hunk header
const set = (s) => new Set(s.split(/\s+/).filter(Boolean));

const C_KW = 'alignas alignof asm auto break case catch class co_await co_return co_yield concept const const_cast consteval constexpr constinit continue decltype default delete do dynamic_cast else enum explicit export extern false final for friend goto if inline mutable namespace new noexcept nullptr operator override private protected public register reinterpret_cast requires restrict return sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union using virtual volatile while NULL';
const C_T = 'bool char char8_t char16_t char32_t double float int long short signed unsigned void wchar_t size_t ssize_t ptrdiff_t intptr_t uintptr_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE string vector map set array String byte boolean word IRAM_ATTR __IO __I __O u8 u16 u32 u64 s8 s16 s32 s64';
const V_KW = 'accept_on alias always always_comb always_ff always_latch and assert assign assume automatic before begin bind bins binsof break buf bufif0 bufif1 case casex casez cell chandle checker class clocking cmos config const constraint context continue cover covergroup coverpoint cross deassign default defparam design disable dist do edge else end endcase endchecker endclass endclocking endconfig endfunction endgenerate endgroup endinterface endmodule endpackage endprimitive endprogram endproperty endsequence endspecify endtable endtask enum event expect export extends extern final first_match for force foreach forever fork forkjoin function generate genvar global highz0 highz1 if iff ifnone ignore_bins illegal_bins implements implies import incdir include initial inout input inside instance interconnect interface intersect join join_any join_none large let liblist library local localparam macromodule matches medium modport module nand negedge new nexttime nmos nor noshowcancelled not notif0 notif1 null or output package packed parameter pmos posedge primitive priority program property protected pull0 pull1 pulldown pullup pure rand randc randcase randsequence rcmos ref reject_on release repeat restrict return rnmos rpmos s_always s_eventually scalared sequence showcancelled small soft solve specify specparam static strong strong0 strong1 struct super sync_accept_on table tagged task this throughout timeprecision timeunit tran type typedef union unique unique0 until untyped use vectored virtual void wait wait_order weak weak0 weak1 while wildcard with within xnor xor';
const V_T = 'bit byte int integer logic longint nettype real realtime reg shortint shortreal signed string supply0 supply1 time tri tri0 tri1 triand trior trireg unsigned uwire wand wire wor';
const VHDL_KW = 'abs access after alias all and architecture array assert attribute begin block body buffer bus case component configuration constant context default disconnect downto else elsif end entity exit file for force function generate generic group guarded if impure in inertial inout is label library linkage literal loop map mod nand new next nor not null of on open or others out package parameter port postponed procedure process property protected pure range record register reject release rem report return rol ror select sequence severity shared signal sla sll sra srl subtype then to transport type unaffected units until use variable vmode vprop vunit wait when while with xnor xor true false';
const VHDL_T = 'std_logic std_logic_vector std_ulogic std_ulogic_vector signed unsigned integer natural positive boolean bit bit_vector character string real time line text severity_level rising_edge falling_edge to_integer to_unsigned to_signed resize';
const TCL_KW = 'after append apply array binary break catch cd close concat continue default dict else elseif eof error eval exec exit expr fconfigure file flush for foreach format gets glob global if incr info interp join lappend lassign lindex linsert list llength load lrange lreplace lsearch lset lsort namespace open package proc puts pwd read regexp regsub rename return scan seek set source split string subst switch tell then time trace try unknown unset update uplevel upvar variable vwait while';
const SDC_KW = 'all_clocks all_fanin all_fanout all_inputs all_outputs all_registers create_clock create_generated_clock current_design get_cells get_clocks get_iobanks get_libs get_nets get_package_pins get_pins get_ports get_property get_pblocks add_cells_to_pblock create_pblock resize_pblock group_path report_timing report_timing_summary report_utilization report_drc set_clock_groups set_clock_latency set_clock_uncertainty set_clock_transition set_driving_cell set_disable_timing set_false_path set_input_delay set_input_transition set_load set_max_delay set_max_fanout set_max_transition set_min_delay set_multicycle_path set_output_delay set_property set_units set_bus_skew set_io set_location_assignment set_global_assignment set_instance_assignment derive_pll_clocks derive_clock_uncertainty read_verilog read_vhdl read_xdc read_sdc synth_design opt_design place_design route_design write_bitstream write_checkpoint create_project add_files launch_runs wait_on_run';
const PY_KW = 'and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield True False None self cls';
const PY_T = 'int float str bytes bool list dict set tuple object type complex range enumerate zip map filter print len open sum min max abs sorted reversed isinstance super property staticmethod classmethod Exception ValueError TypeError KeyError RuntimeError np pd plt';
const RUST_KW = 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type union unsafe use where while macro_rules';
const RUST_T = 'bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box Rc Arc Some None Ok Err HashMap';
const JS_KW = 'abstract as async await break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let module namespace new null of override private protected public readonly return satisfies set static super switch this throw true try type typeof undefined unique var void while with yield';
const JS_T = 'any bigint boolean never number object string symbol unknown Array Date Error JSON Map Math Number Object Promise RegExp Set String Uint8Array console document window process require';
const SH_KW = 'if then else elif fi for while until do done case esac in function select time return exit break continue local export readonly declare typeset unset shift trap source alias eval exec set';
const SH_T = 'echo printf cd ls cp mv rm mkdir cat grep sed awk find sort uniq head tail cut tr xargs tee test read sudo apt apt-get pip npm node python python3 git make cmake curl wget tar ssh scp docker chmod chown kill sleep wait true false';
const PS_KW = 'begin break catch class continue data define do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in param process return static switch throw trap try until using var while';
const SCAD_KW = 'module function if else for intersection_for let assign each include use true false undef echo assert';
const SCAD_T = 'cube sphere cylinder polyhedron square circle polygon text import surface linear_extrude rotate_extrude projection translate rotate scale resize mirror multmatrix color offset hull minkowski union difference intersection render children abs sign sin cos tan acos asin atan atan2 floor round ceil ln len log pow sqrt exp rands min max norm cross concat lookup str chr ord search version parent_module';
const LD_KW = 'MEMORY SECTIONS PROVIDE PROVIDE_HIDDEN KEEP ENTRY ALIGN ALIGN_WITH_INPUT AT ORIGIN LENGTH ASSERT INCLUDE INPUT GROUP OUTPUT OUTPUT_FORMAT OUTPUT_ARCH SEARCH_DIR STARTUP EXTERN PHDRS VERSION BYTE SHORT LONG QUAD FILL SORT SORT_BY_NAME SORT_BY_ALIGNMENT SORT_BY_INIT_PRIORITY EXCLUDE_FILE COMMON CONSTRUCTORS LOADADDR ADDR SIZEOF SIZEOF_HEADERS DEFINED ABSOLUTE MAX MIN NOLOAD NOCROSSREFS REGION_ALIAS CREATE_OBJECT_SYMBOLS DISCARD';
const ASM_KW = 'mov movs movt movw ldr ldrb ldrh ldrd ldm ldmia str strb strh strd stm stmdb push pop add adds sub subs mul muls mla udiv sdiv and orr eor bic lsl lsr asr ror cmp cmn tst b bl bx blx beq bne bgt blt bge ble bhi bls bcs bcc cbz cbnz nop wfi wfe svc cpsid cpsie dmb dsb isb mrs msr lea call ret jmp je jne jz jnz jg jl int syscall xor or not neg inc dec shl shr test li la lw lh lb sw sh sb addi andi ori xori slli srli srai lui auipc jal jalr j jr ecall ebreak mret fence csrr csrw csrs csrc beqz bnez rjmp rcall reti ldi sbi cbi out in sts lds';

// quote: string delimiters; triple: python style; line/block: comments;
// call: colour name( as a function; pre: a regex tried at the start of a line.
const cLike = (kw, ty, x = {}) => ({ line: ['//'], block: [['/*', '*/']], quote: '"\'', kw: set(kw), ty: set(ty), call: true, pre: /[ \t]*#[ \t]*\w+/y, ...x });
const LANG = {
  c: cLike(C_KW, C_T),
  verilog: cLike(V_KW, V_T, { quote: '"', dir: /`\w+/y, sys: /\$\w+/y, num: /(?:\d[\d_]*)?'[sS]?[bodhBODH][ \t]*[0-9a-fA-FxXzZ?_]+|'[01xXzZ]|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?(?:[munpf]?s\b)?/y, pre: null, attr: ['(*', '*)'] }),
  vhdl: { line: ['--'], block: [['/*', '*/']], quote: '"', chr: true, kw: set(VHDL_KW), ty: set(VHDL_T), ci: true, call: false, num: /\d[\d_]*#[0-9a-fA-F_.]+#|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/y, extra: /[xXbBoO](?="[0-9a-fA-F_XZUL-]*")/y },
  tcl: { line: ['#'], quote: '"', kw: set(TCL_KW), ty: set(SDC_KW), vars: /\$(?:\{[^}\n]{0,400}\}|[\w:]+)/y, flag: /-[a-zA-Z_]\w*/y },
  python: { line: ['#'], quote: '"\'', triple: true, kw: set(PY_KW), ty: set(PY_T), call: true, extra: /[rRbBfFuU]{1,2}(?=["'])/y, pre: /[ \t]*@[\w.]+/y },
  rust: cLike(RUST_KW, RUST_T, { quote: '"', chr: true, macro: /[a-zA-Z_]\w*!(?!=)/y, pre: /[ \t]*#!?\[[^\]\n]*\]/y }),
  js: cLike(JS_KW, JS_T, { quote: '"\'`', multi: '`', pre: /[ \t]*@\w+/y, regex: true }),
  json: { quote: '"', kw: set('true false null'), ty: new Set(), key: true, line: ['//'], block: [['/*', '*/']] },
  yaml: { line: ['#'], quote: '"\'', kw: set('true false null yes no on off True False'), ty: new Set(), ykey: true, pre: /---|\.\.\./y, vars: /[&*][\w-]+/y },
  toml: { line: ['#'], quote: '"\'', triple: true, kw: set('true false inf nan'), ty: new Set(), ykey: true, sect: true },
  ini: { line: ['#', ';'], quote: '"', kw: set('true false yes no on off'), ty: new Set(), ykey: true, sect: true },
  shell: { line: ['#'], wordComment: true, quote: '"\'', kw: set(SH_KW), ty: set(SH_T), multi: '"\'', vars: /\$(?:\{[^}\n]{0,400}\}|[\w@#?*!$-])\w*/y, flag: /--?[a-zA-Z][\w-]*/y },
  powershell: { line: ['#'], block: [['<#', '#>']], quote: '"\'', esc: '`', multi: '"\'', kw: set(PS_KW), ty: new Set(), ci: true, vars: /\$(?:\{[^}\n]{0,400}\}|[\w:?$^]+)/y, flag: /-[a-zA-Z]\w*/y, extra: /\[[A-Za-z][\w.]*(?:\[\])?\]/y, cmdlet: /[A-Z][a-zA-Z]+-[A-Z]\w*/y },
  scad: cLike(SCAD_KW, SCAD_T, { quote: '"', pre: null, vars: /\$\w+/y }),
  spice: { spice: true, ci: true, quote: '"\'', kw: set('ac dc tran sin pulse pwl exp sffm op noise tf four param step temp global options include lib ends subckt model ic nodeset save meas measure print plot probe control endc end'), ty: set('npn pnp nmos pmos njf pjf d r c l sw csw'), num: /-?\d+(?:\.\d*)?(?:[eE][+-]?\d+|(?:meg|mil|[fpnumkgt])[a-z]*)?|-?\.\d+(?:[eE][+-]?\d+)?[a-z]*/iy },
  sexpr: { line: [], quote: '"', kw: new Set(), ty: set('yes no true false default none solid'), head: true, ci: false },
  ld: cLike(LD_KW, '', { call: false, extra: /\.[\w.]+(?=[\s:)*{])/y }),
  asm: { line: ['//', ';', '@', '#'], asm: true, block: [['/*', '*/']], quote: '"', kw: set(ASM_KW), ty: new Set(), ci: true, vars: /%\w+|\$\w+/y, num: /[#$]?-?(?:0x[0-9a-fA-F]+|0b[01]+|\d+)\b/y },
  make: { line: ['#'], quote: '', kw: set('ifeq ifneq ifdef ifndef else endif include define endef export override unexport vpath'), ty: new Set(), make: true, vars: /\$(?:\([^)\n]{0,400}\)|\{[^}\n]{0,400}\}|[@<^+?*%$])/y },
  cmake: { line: ['#'], block: [['#[[', ']]']], quote: '"', kw: set('if elseif else endif foreach endforeach while endwhile function endfunction macro endmacro return include'), ci: true, ty: set('PUBLIC PRIVATE INTERFACE REQUIRED VERSION'), call: true, vars: /\$(?:ENV)?\{[^}\n]{0,400}\}/y },
  xml: { xml: true },
  css: { block: [['/*', '*/']], quote: '"\'', kw: new Set(), ty: new Set(), line: [], extra: /@[\w-]+|#[0-9a-fA-F]{3,8}\b/y, ykey: true, vars: /--[\w-]+/y },
  gcode: { gcode: true },
  markdown: { markdown: true },
  diff: { diff: true },
  matlab: { line: ['%', '#'], quote: '"', kw: set('break case catch classdef continue else elseif end for function global if otherwise parfor persistent return switch try while endfunction endif endfor endwhile'), ty: new Set(), call: true },
  lua: { line: ['--'], block: [['--[[', ']]']], quote: '"\'', kw: set('and break do else elseif end false for function goto if in local nil not or repeat return then true until while'), ty: new Set(), call: true },
  go: cLike('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota', 'bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any make len cap append', { quote: '"\'`', multi: '`', pre: null }),
  java: cLike('abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new null package private protected public return static super switch synchronized this throw throws try var void volatile while true false val fun when object override', 'boolean byte char double float int long short String Integer List Map', { pre: /[ \t]*@\w+/y }),
  sql: { line: ['--'], block: [['/*', '*/']], quote: '\'"', ci: true, kw: set('select from where and or not in is null insert into values update set delete create table index view drop alter join left right inner outer on group by order having limit offset as distinct union all case when then else end primary key foreign references default unique'), ty: set('int integer text real blob varchar date timestamp boolean numeric count sum avg min max') },
};
const EXT = {
  c: 'c h cc cpp cxx hh hpp hxx ino pde cl cu dts dtsi overlay', verilog: 'v vh sv svh svi vams va', vhdl: 'vhd vhdl', tcl: 'tcl xdc sdc qsf tm do ucf lpf pcf', python: 'py pyi pyw sage', rust: 'rs', js: 'js mjs cjs jsx ts tsx mts cts', json: 'json jsonc json5 geojson webmanifest ipynb kicad_pro yosys',
  yaml: 'yml yaml clang-format', toml: 'toml', ini: 'ini cfg conf properties editorconfig gitconfig service desktop ioc kconfig env', shell: 'sh bash zsh ksh fish bashrc zshrc profile', powershell: 'ps1 psm1 psd1', scad: 'scad', spice: 'cir ckt sp spi spice net sub mod asc',
  sexpr: 'kicad_sch kicad_pcb kicad_mod kicad_sym kicad_wks kicad_dru sch_line el lisp scm clj dsn ses edn', ld: 'ld lds icf', asm: 's asm inc', make: 'mk mak make', cmake: 'cmake', xml: 'xml html htm xhtml svg sdf urdf xacro xsd xsl plist ui qrc csproj vcxproj xci bd ipxact', css: 'css scss less',
  gcode: 'gcode gco nc ngc tap cnc', markdown: 'md markdown mdx rst', diff: 'diff patch', matlab: 'm', lua: 'lua', go: 'go', java: 'java kt kts groovy gradle scala swift cs', sql: 'sql',
};
const BY_EXT = new Map();
for (const [l, e] of Object.entries(EXT)) for (const x of e.split(' ')) BY_EXT.set(x, l);

export function languageOf(filename, text = '') {
  const base = String(filename || '').split(/[\\/]/).pop();
  const low = base.toLowerCase();
  if (/^(gnu)?makefile(\..+)?$/.test(low)) return 'make';
  if (low === 'cmakelists.txt') return 'cmake';
  if (/^(dockerfile|containerfile)/.test(low)) return 'shell';
  if (/^\.(bashrc|zshrc|profile|bash_profile|bash_aliases|env.*)$/.test(low)) return 'shell';
  if (/^\.(gitconfig|editorconfig|npmrc)$/.test(low)) return 'ini';
  const dot = low.lastIndexOf('.');
  const ext = dot >= 0 ? low.slice(dot + 1) : '';
  if (ext === 'm' && /^\s*[@#]import|@interface|@implementation/m.test(text.slice(0, 4000))) return 'c';
  if (BY_EXT.has(ext)) return BY_EXT.get(ext);
  if (Object.prototype.hasOwnProperty.call(LANG, low)) return low; // a fence's language: ```rust
  if (BY_EXT.has(low)) return BY_EXT.get(low);
  const alias = { 'c++': 'c', cplusplus: 'c', arduino: 'c', systemverilog: 'verilog', typescript: 'js', javascript: 'js', jsx: 'js', tsx: 'js', console: 'shell', 'shell-session': 'shell', shellscript: 'shell', posh: 'powershell', pwsh: 'powershell', openscad: 'scad', ngspice: 'spice', lisp: 'sexpr', scheme: 'sexpr', makefile: 'make', html: 'xml', __proto__: null, dockerfile: 'shell', golang: 'go', kotlin: 'java', csharp: 'java', swift: 'java', octave: 'matlab', armasm: 'asm', nasm: 'asm', linkerscript: 'ld' }[low];
  if (alias) return alias;
  if (/^#!.*\b(python)/.test(text)) return 'python';
  if (/^#!.*\b(bash|sh|zsh)\b/.test(text)) return 'shell';
  if (/^#!.*\bnode\b/.test(text)) return 'js';
  return null;
}

const MAX_CHARS = 1100000; // about 1 MiB; bigger files stay plain
const MAX_PIECES = 120000; // each one becomes an element
const MAX_MS = 1200;       // odd files (one endless line) stay plain rather than hang

// -> [[cls, text], …] or null when the text should stay plain
export function tokenize(text, filename) {
  const name = languageOf(filename, text);
  if (!name || text.length > MAX_CHARS) return null;
  const L = LANG[name];
  const out = [];
  let plain = 0; // start of the text not yet put out
  const put = (cls, a, b) => {
    if (b <= a) return;
    if (a > plain) out.push(['', text.slice(plain, a)]);
    const last = out[out.length - 1];
    if (last && last[0] === cls && a === plain) last[1] += text.slice(a, b); else out.push([cls, text.slice(a, b)]);
    plain = b;
  };
  const scan = L.xml ? xml : L.diff ? diff : L.gcode ? gcode : L.markdown ? markdown : code;
  const stop = performance.now() + MAX_MS;
  if (scan(text, L, put, () => out.length > MAX_PIECES || performance.now() > stop) === false) return null;
  if (plain < text.length) out.push(['', text.slice(plain)]);
  return out;
}

const WORD = /[A-Za-z_][\w]*/y;
const NUM = /0[xX][0-9a-fA-F_]+[uUlLzZ]*|0[bB][01_]+[uUlL]*|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?[fFlLuUnjJ%]*/y;
const at = (re, s, i) => { re.lastIndex = i; const m = re.exec(s); return m ? m[0] : null; };

function code(s, L, put, full) {
  const n = s.length;
  const quotes = L.quote || '';
  const num = L.num || NUM;
  let i = 0, bol = true, prev = ''; // prev: last significant character
  let budget = 0;
  while (i < n) {
    if ((++budget & 63) === 0 && full()) return false;
    const ch = s[i];
    if (ch === '\n') { bol = true; prev = ''; i++; continue; }
    if (bol) {
      bol = false;
      const end0 = s.indexOf('\n', i), end = end0 < 0 ? n : end0;
      if (L.pre) { const m = at(L.pre, s, i); if (m) { put('p', i, i + m.length); i += m.length; const inc = /include/.test(m) && at(/[ \t]*<[^>\n]*>/y, s, i); if (inc) { put('s', i, i + inc.length); i += inc.length; } continue; } }
      if (L.sect) { const m = at(/[ \t]*\[[^\]\n]*\]+/y, s, i); if (m) { put('o', i, i + m.length); i += m.length; continue; } }
      if (L.ykey) { const m = at(/[ \t]*(?:- )*["']?[A-Za-z_$][\w $./-]*["']?(?=[ \t]*[:=](?:[ \t\n]|$|[^:=/]))/y, s, i); if (m && !(L.kw.has(m.trim()))) { put('v', i, i + m.length); i += m.length; prev = 'a'; continue; } }
      if (L.make) {
        const m = at(/[A-Za-z_.][\w.-]*(?=[ \t]*(?:[:+?!]?=))/y, s, i);
        if (m) { put('v', i, i + m.length); i += m.length; continue; }
        const t = s[i] !== '\t' && at(/[^\s:#=][^:#=\n]*(?=::?(?:[^=]|$))/y, s, i);
        if (t && !L.kw.has(t.split(/\s/)[0])) { put('f', i, i + t.length); i += t.length; continue; }
      }
      if (L.asm) { const m = at(/[ \t]*[\w.$]+:/y, s, i); if (m) { put('f', i, i + m.length); i += m.length; continue; } const d = at(/[ \t]*\.\w+/y, s, i); if (d) { put('p', i, i + d.length); i += d.length; continue; } }
      if (L.spice) {
        if (ch === '*') { put('c', i, end); i = end; continue; }
        if (ch === '.') { const m = at(/\.\w+/y, s, i); if (m) { put('k', i, i + m.length); i += m.length; continue; } }
        const m = at(/[A-Za-z][\w.]*/y, s, i);
        if (m) { put('f', i, i + m.length); i += m.length; continue; }
      }
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    // Comments
    let hit = false;
    if (L.block) for (const [a, b] of L.block) if (s.startsWith(a, i)) { const e = s.indexOf(b, i + a.length); const j = e < 0 ? n : e + b.length; put('c', i, j); i = j; hit = true; break; }
    if (hit) continue;
    if (L.line) for (const a of L.line) if (s.startsWith(a, i) && !(L.wordComment && i && !/\s|[;(]/.test(s[i - 1])) && !(L.asm && a === '#' && /[\d$-]/.test(s[i + 1] || '')) && !(name0(L, 'tcl') && !/[\n;]/.test(prev || '\n') && prev)) { const e = s.indexOf('\n', i); const j = e < 0 ? n : e; put('c', i, j); i = j; hit = true; break; }
    if (hit) { prev = ''; continue; }
    if (L.spice && (ch === ';' || (ch === '$' && /\s/.test(s[i + 1] || ' ')))) { const e = s.indexOf('\n', i); const j = e < 0 ? n : e; put('c', i, j); i = j; continue; }
    if (L.attr && s.startsWith(L.attr[0], i) && s[i + 2] !== ')') { const e = s.indexOf(L.attr[1], i); if (e > 0 && e - i < 500) { put('p', i, e + 2); i = e + 2; continue; } }
    // Strings
    if (L.extra) { const m = at(L.extra, s, i); if (m && !(i && /\w/.test(s[i - 1]))) { put('t', i, i + m.length); i += m.length; continue; } }
    if (quotes.includes(ch)) {
      let j;
      if (L.triple && s[i + 1] === ch && s[i + 2] === ch) { const e = s.indexOf(ch + ch + ch, i + 3); j = e < 0 ? n : e + 3; } else {
        const esc = L.esc || '\\', multi = (L.multi || '').includes(ch);
        j = i + 1;
        while (j < n && s[j] !== ch) { if (s[j] === '\n' && !multi) break; if (s[j] === esc) { j++; if (s[j] === '\r') j++; } j++; }
        if (s[j] === ch) j++;
        j = Math.min(j, n);
      }
      const key = L.key && at(/[ \t]*:/y, s, j);
      put(key ? 'v' : 's', i, j); i = j; prev = '"';
      continue;
    }
    if (L.chr && ch === '\'') { const m = at(/'(?:\\.[^'\n]{0,8}|[^'\\\n])'/y, s, i); if (m) { put('s', i, i + m.length); i += m.length; continue; } if (L.macro) { const l = at(/'\w+/y, s, i); if (l) { put('v', i, i + l.length); i += l.length; continue; } } }
    if (L.regex && ch === '/' && /[=(,:;!&|?{}[\n]|^$/.test(prev)) { const m = at(/\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y, s, i); if (m) { put('s', i, i + m.length); i += m.length; prev = '"'; continue; } }
    // Names with a sigil
    let m = (L.dir && at(L.dir, s, i));
    if (m) { put('p', i, i + m.length); i += m.length; continue; }
    if ((m = L.sys && at(L.sys, s, i))) { put('f', i, i + m.length); i += m.length; continue; }
    if ((m = L.vars && at(L.vars, s, i))) { put('v', i, i + m.length); i += m.length; prev = 'a'; continue; }
    if ((m = L.flag && !/[\w)\]]/.test(s[i - 1] || ' ') && at(L.flag, s, i))) { put('v', i, i + m.length); i += m.length; prev = 'a'; continue; }
    if ((m = L.cmdlet && at(L.cmdlet, s, i))) { put('f', i, i + m.length); i += m.length; prev = 'a'; continue; }
    // KiCad and other s-expressions: the word after "(" names the thing.
    if (L.head && ch === '(') { const w = at(/\(\s*([\w.+*/-]+)/y, s, i); if (w) { const a = i + w.length - w.replace(/^\(\s*/, '').length; put('k', a, i + w.length); i += w.length; continue; } }
    // Numbers
    if ((ch >= '0' && ch <= '9') || ch === '.' || (L.num && /['#$-]/.test(ch)) || (L.head && ch === '-')) {
      const re = L.head ? /-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w-])/y : num;
      if (!(i && /[A-Za-z_]/.test(s[i - 1]))) { m = at(re, s, i); if (m && /\d/.test(m)) { put('n', i, i + m.length); i += m.length; prev = '0'; continue; } if (m && L.num && /^'[xXzZ]/.test(m)) { put('n', i, i + m.length); i += m.length; continue; } }
    }
    // Words
    m = at(WORD, s, i);
    if (m) {
      const j = i + m.length;
      const w = L.ci ? m.toLowerCase() : m;
      if (L.macro) { const q = at(L.macro, s, i); if (q) { put('p', i, i + q.length); i += q.length; prev = 'a'; continue; } }
      if (prev === '.' && !L.vars) { if (L.call && s[j] === '(') put('f', i, j); } else if (L.kw.has(w)) put('k', i, j); else if (L.ty.has(w) || L.ty.has(m)) put('t', i, j);
      else if (L.call && (s[j] === '(' || (s[j] === ' ' && s[j + 1] === '('))) put('f', i, j);
      else if (L.call && /^[A-Z][A-Z0-9_]{2,}$/.test(m)) put('v', i, j); // constants and macros
      i = j; prev = 'a';
      continue;
    }
    prev = ch;
    i++;
  }
  return true;
}
const name0 = (L, k) => L === LANG[k];

function eachLine(s, f) {
  let i = 0;
  while (i < s.length) { let e = s.indexOf('\n', i); if (e < 0) e = s.length; if (f(i, e) === false) return false; i = e + 1; }
  return true;
}
function diff(s, L, put, full) {
  return eachLine(s, (a, b) => {
    if (full()) return false;
    const c = s[a];
    if (/^(diff |index |--- |\+\+\+ |new file|deleted file|rename |similarity |old mode|new mode)/.test(s.slice(a, Math.min(b, a + 20)))) put('o', a, b);
    else if (c === '+') put('a', a, b); else if (c === '-') put('d', a, b); else if (c === '@') put('h', a, b);
    return true;
  });
}
function gcode(s, L, put, full) {
  const re = /;.*|\([^)\n]{0,400}\)|[A-Za-z][+-]?(?:\d+\.?\d*|\.\d+)?|"[^"\n]*"|#\d+/g;
  let m, k = 0;
  while ((m = re.exec(s))) {
    if ((++k & 63) === 0 && full()) return false;
    const c = m[0][0].toUpperCase(), a = m.index, b = a + m[0].length;
    if (c === ';' || c === '(') put('c', a, b);
    else if (c === '"') put('s', a, b);
    else if (c === 'G' || c === 'M' || c === 'T') put(c === 'G' ? 'k' : c === 'M' ? 'p' : 't', a, b);
    else if (c === '#') put('v', a, b);
    else if (m[0].length > 1 && 'XYZABCIJKEFSPRHDNUVWLQ'.includes(c)) { put('v', a, a + 1); put('n', a + 1, b); }
  }
  return true;
}
function markdown(s, L, put, full) {
  let fence = null;
  return eachLine(s, (a, b) => {
    if (full()) return false;
    if (b - a > 5000) return true; // no real line; the patterns below would crawl
    const l = s.slice(a, b);
    const f = /^\s*(```+|~~~+)/.exec(l);
    if (f) { put('p', a, b); fence = fence ? (l.trim().startsWith(fence) ? null : fence) : f[1]; return true; }
    if (fence) { put('s', a, b); return true; }
    if (/^#{1,6}\s/.test(l) || /^(=+|-{3,}|\*{3,})\s*$/.test(l)) { put('o', a, b); return true; }
    if (/^\s*>/.test(l)) { put('c', a, b); return true; }
    const li = /^\s*(?:[-*+]|\d+[.)])\s(?:\[[ xX]\]\s)?/.exec(l);
    if (li) put('k', a, a + li[0].length);
    const re = /`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|!?\[[^\]]*\]\([^)]*\)|<https?:[^>]+>|https?:\/\/[^\s)>]+/g;
    re.lastIndex = li ? li[0].length : 0;
    let m;
    while ((m = re.exec(l))) put(m[0][0] === '`' ? 's' : /^[*_]/.test(m[0]) ? 't' : 'f', a + m.index, a + m.index + m[0].length);
    return true;
  });
}
function xml(s, L, put, full) {
  const re = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<[?!/]?[\w:.-]+|[?/]?>|&#?\w+;/g;
  let m, k = 0, tag = false, last = 0;
  const attrs = (a, b) => { const r = /([\w:.-]+)(\s*=\s*)("[^"]*"|'[^']*')?/g; r.lastIndex = 0; const t = s.slice(a, b); let q; while ((q = r.exec(t))) { put('v', a + q.index, a + q.index + q[1].length); if (q[3]) { const e = a + q.index + q[0].length; put('s', e - q[3].length, e); } } };
  while ((m = re.exec(s))) {
    if ((++k & 63) === 0 && full()) return false;
    const a = m.index, b = a + m[0].length, c = m[0];
    if (c.startsWith('<!--')) put('c', a, b);
    else if (c.startsWith('<![')) put('s', a, b);
    else if (c[0] === '&') put('n', a, b);
    else if (c[0] === '<') { put('k', a, b); tag = true; last = b; } else if (tag) {
      // A ">" inside an attribute value doesn't end the tag.
      const inner = s.slice(last, a);
      if ((inner.split('"').length & 1) === 0) continue;
      attrs(last, a); put('k', a, b); tag = false;
    }
  }
  return true;
}
