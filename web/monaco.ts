// The code viewer's editor engine (P7-T04), built by build.ts into dist/monaco/ as an entry of its own and loaded by
// ui/patterns/monaco.ts on first use, so the app's own bundle does not carry Monaco's megabytes. Only what a read-only
// viewer uses: the editor and diff editor, find, folding, bracket matching, copy and the context menu, and the
// syntax-only languages (no language service, so no worker beyond the editor's own). The package exports its modules
// as `monaco-editor/<path under esm/vs>.js`; the codicon stylesheet is not exported, so it comes by file path.
import * as monaco from 'monaco-editor/editor/editor.api.js'
import './node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css'
import 'monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution.js'
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js'
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard.js'
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js'
import 'monaco-editor/editor/contrib/folding/browser/folding.js'
import 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js'
import 'monaco-editor/features/find/register.js'
import 'monaco-editor/basic-languages/monaco.contribution.js'

export { monaco }
