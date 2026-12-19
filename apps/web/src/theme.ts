// 日间、夜间两套配色的切换。
// 没选过就跟随系统；点过顶栏的按钮后记在浏览器里，以后都用选过的。
// 页面一打开就要定下来，否则会先闪一下另一套颜色，所以 index.html 里也有一段同样的判断。

export type Theme = 'light' | 'dark'

const key = 'cyrano-theme'

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

export function setTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
  try {
    localStorage.setItem(key, theme)
  } catch {
    // 浏览器不让存就只管这一次
  }
}
