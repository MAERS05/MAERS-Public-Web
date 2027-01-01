/** 供本机与后台共享影视标签规则的命令行入口。 */

import { readFileSync } from 'node:fs'
import { filmSourceTagNames } from '../../frontend/src/lib/film-tags.ts'

const sources = JSON.parse(readFileSync(0, 'utf8'))
process.stdout.write(JSON.stringify(sources.map(filmSourceTagNames)))
