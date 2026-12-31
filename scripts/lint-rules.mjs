// Mousse's own lint rules, loaded by .oxlintrc.json.

/** A rule that reports every node matching one of `selectors` (selector -> message). */
const selectorRule = (selectors) => ({
  meta: { type: 'problem', schema: [] },
  create: (context) => Object.fromEntries(Object.entries(selectors).map(([selector, message]) =>
    [selector, (node) => context.report({ node, message })]))
})

// No process Mousse starts may open a console window on Windows. Electron already starts plain spawns of its
// background processes with CREATE_NO_WINDOW (a console with no window, shared by the program's own children); these
// are the few ways to lose that. Options are matched where they are written: in a call or assigned to a variable.
// Disable a line only with the reason (`-- reason`) its target cannot show a window.
export default {
  meta: { name: 'mousse' },
  rules: {
    'no-console-window': selectorRule({
      ':matches(CallExpression, NewExpression, VariableDeclarator) > ObjectExpression > Property[key.name="detached"][value.type="Literal"][value.value=true]':
        'On Windows `detached: true` starts the program with no console at all, so every console program it starts opens a visible one. Guard it by platform, or give the reason this target is safe.',
      ':matches(CallExpression, NewExpression, VariableDeclarator) > ObjectExpression > Property[key.name="windowsHide"][value.type="Literal"][value.value=false]':
        '`windowsHide: false` lets a console window show on Windows. Give the reason it must.'
    }),
    'no-native-process-start': selectorRule({
      'Literal[value=/CreateProcess/], TemplateElement[value.raw=/CreateProcess/]':
        'Start Windows processes through child_process or the launchers that hide their console (windowsGitProcess.ts, windowsProviderProcess.ts).'
    }),
    'no-inherited-stdio': selectorRule({
      'Property[key.name="stdio"] > Literal[value="inherit"], Property[key.name="stdio"] > ArrayExpression > Literal[value="inherit"], Property[key.name="stdio"] > ArrayExpression > Literal[raw=/^\\d+$/], Property[key.name="stdio"] > ArrayExpression > MemberExpression[object.name="process"]':
        'A background process has no console to share: an inherited stdio handle makes Node skip CREATE_NO_WINDOW on Windows, so a console program opens a window. Use pipes or ignore, or give the reason this target is safe.'
    })
  }
}
