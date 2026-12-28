import { createCn } from 'cn/config'

/**
 * Class names joined (clsx) and their Tailwind conflicts resolved (tailwind-merge), with the theme's own font size: `text-body`
 * (index.css) is a size. Without saying so it is read as a colour, and `cn('text-body', 'text-foreground')` drops the size.
 */
export const cn = createCn({ extend: { classGroups: { 'font-size': [{ text: ['body'] }] } } })
