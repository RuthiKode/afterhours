// Simplified coastlines in a 360 × 180 longitude/latitude grid.
export const land = `<defs><pattern id="grid" width="30" height="30" patternUnits="userSpaceOnUse">
<path d="M30 0H0V30" fill="none" stroke="#324057" stroke-width=".4"/></pattern></defs>
<rect width="360" height="180" fill="url(#grid)"/><path fill="#30435a" d="
M12 24L24 19 41 21 62 17 85 20 97 29 86 34 96 39 106 29 125 39 114 44 105 49 99 58 100 65 91 60 83 62 83 69 91 71 96 80 103 82 96 83 84 74 74 68 63 57 56 48 55 40 42 31 30 31 18 35 27 29Z
M108 14L134 6 162 9 156 23 138 31 125 24Z M65 16L90 8 101 14 88 20Z M95 66L105 70 116 71 110 68Z
M100 81L110 78 129 87 132 92 145 97 140 111 130 118 119 130 114 144 106 146 108 125 104 107 99 99Z
M163 75L171 60 188 53 199 57 213 59 223 77 231 78 222 91 219 104 211 116 200 125 194 122 189 107 190 96 182 94 171 95Z M224 103L230 101 227 115 224 115Z
M171 54L170 47 179 46 182 39 189 36 185 31 199 20 210 20 209 30 221 24 235 23 247 18 271 13 292 17 310 17 320 20 343 21 360 24 349 30 341 39 335 31 322 37 315 45 308 49 307 54 300 53 303 62 290 70 287 80 280 75 282 88 272 69 268 68 258 82 249 66 239 65 235 62 231 71 224 77 215 61 209 55 205 54 204 50 198 48 196 52 190 46 183 47 179 54Z
M170 39L174 32 178 31 181 39Z M310 58L320 53 324 46 322 55Z M275 89L285 91 290 98Z M289 89L297 83 299 93 292 94Z M286 97L302 99 295 100Z M310 91L326 95 331 101 311 96Z
M293 112L303 107 311 102 318 107 323 101 334 117 330 128 319 129 312 122 296 125Z M325 131L329 132 327 134Z M346 136L357 127 353 133Z
M0 162L55 165 116 154 121 161 180 160 231 156 290 157 340 166 360 164V180H0Z"/>`;

export const style = `
:root{color-scheme:dark;--mint:#67efd0;--rose:#ff8299;--muted:#adbed4;--line:#2a394e}
html{background:radial-gradient(ellipse at 10% 0,#162941,transparent 40rem),#080f1c;color:#eef6ff}
body{max-width:960px;margin:auto;padding:clamp(16px,4vw,48px);font:16px/1.55 system-ui;overflow-wrap:anywhere}
header{color:var(--mint);letter-spacing:.15em;font:bold 13px monospace}h1{font-size:clamp(34px,7vw,68px);letter-spacing:-.055em;margin:.25em 0 0}
h2{letter-spacing:-.035em;margin:0 0 16px}small,ol,p{color:var(--muted)}b{color:var(--mint)}strong{color:var(--rose)}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(135px,45%),1fr));gap:10px;margin:32px 0 10px}
section,main div{border:1px solid var(--line);background:#101b2c;border-radius:18px;padding:clamp(14px,3vw,26px)}
main div{font-size:14px;color:var(--muted)}main b{display:block;font-size:clamp(21px,4vw,34px);letter-spacing:-.04em}
section{margin-top:22px}svg{display:block;width:100%;background:#0b1423;border-radius:12px;margin:18px 0}circle{stroke:#101b2c;stroke-width:.28;fill:#adbed4}
#before:checked~svg .b-fail,#after:checked~svg .a-fail{fill:var(--rose)}#before:checked~svg .b-pass,#after:checked~svg .a-pass{fill:var(--mint)}
input{position:absolute;opacity:0}label{display:inline-block;padding:8px 20px;cursor:pointer;border-radius:24px;color:var(--muted)}input:checked+label{background:var(--mint);color:#091528}input:focus-visible+label{outline:2px solid white}
details,li{border-top:1px solid var(--line);padding:12px 0}summary{cursor:pointer;font-weight:600}summary b{margin-left:.6em}pre,ol{font:13px/1.65 monospace}pre{white-space:pre-wrap;background:#080f1c;padding:14px;border-radius:10px}ol{padding:0;list-style:none;margin:0}`;
