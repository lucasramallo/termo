import type { MenuItemConstructorOptions } from 'electron'

/**
 * The menu of macOS. The keys come with the roles, so what has no role has no
 * key: with theirs, minimizing and closing would take Cmd+M and Cmd+W, which
 * are of the panes. Nothing reloads the page, which Cmd+Shift+R did.
 */
export function macMenu(): MenuItemConstructorOptions[] {
  return [
    {
      label: 'Termo',
      submenu: [
        { role: 'about', label: 'Sobre o Termo' },
        { type: 'separator' },
        { role: 'services', label: 'Serviços' },
        { type: 'separator' },
        { role: 'hide', label: 'Ocultar Termo' },
        { role: 'hideOthers', label: 'Ocultar Outros' },
        { role: 'unhide', label: 'Mostrar Tudo' },
        { type: 'separator' },
        { role: 'quit', label: 'Encerrar Termo' }
      ]
    },
    {
      label: 'Editar',
      submenu: [
        { role: 'undo', label: 'Desfazer' },
        { role: 'redo', label: 'Refazer' },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' },
        { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar Tudo' }
      ]
    },
    {
      // macOS adds the open windows to it.
      role: 'window',
      label: 'Janela',
      submenu: [
        { label: 'Minimizar', click: (_, window) => window?.minimize() },
        { role: 'zoom', label: 'Zoom' },
        { role: 'togglefullscreen', label: 'Tela Cheia' },
        { label: 'Fechar janela', click: (_, window) => window?.close() },
        { type: 'separator' },
        { role: 'front', label: 'Trazer Todas para a Frente' }
      ]
    }
  ]
}
