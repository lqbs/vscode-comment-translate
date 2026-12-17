import type { CodeLensProvider, ProviderResult, TextDocument } from 'vscode'
import { CodeLens, EventEmitter, Range, languages } from 'vscode'

class PlaceholderCodeLensProvider implements CodeLensProvider {
  public linesOfDoc = new Map<string, Map<number, number>>()

  changeCodeLensesEmitter = new EventEmitter<void>()

  onDidChangeCodeLenses = this.changeCodeLensesEmitter.event

  provideCodeLenses(document: TextDocument): ProviderResult<CodeLens[]> {
    const codeLens: CodeLens[] = []
    const lines = this.linesOfDoc.get(document.uri.toString())
    if (!lines)
      return codeLens

    for (const line of lines.keys()) {
      codeLens.push(new CodeLens(new Range(line,0,line,0), {
        title: ' ',
        command: '',
      }));
    }
    return codeLens;
  }
}

let instance: PlaceholderCodeLensProvider

function refresh() {
  instance.changeCodeLensesEmitter.fire()
}


function append(document:TextDocument, rangeList:number[]) {
  const uri = document.uri.toString()
  let lines = instance.linesOfDoc.get(uri)
  if (!lines) {
    lines = new Map();
    instance.linesOfDoc.set(uri, lines);
  }

  let changed = false
  new Set(rangeList).forEach((line) => {
    const prev = lines!.get(line) ?? 0
    lines!.set(line, prev + 1)
    if (prev === 0) {
      changed = true
    }
  })

  if (changed) {
    refresh();
  }
}

function remove(document: TextDocument, rangeList: number[]) {
  const uri = document.uri.toString()
  const lines = instance.linesOfDoc.get(uri)
  if (!lines) {
    return
  }

  let changed = false
  new Set(rangeList).forEach((line) => {
    const prev = lines.get(line)
    if (prev === undefined) {
      return
    }
    const next = prev - 1
    if (next <= 0) {
      lines.delete(line)
      changed = true
    } else {
      lines.set(line, next)
    }
  })

  if (lines.size === 0) {
    instance.linesOfDoc.delete(uri)
  }

  if (changed) {
    refresh()
  }
}

function cleanAll() {
  instance.linesOfDoc.clear()
  refresh()
}

export function usePlaceholderCodeLensProvider() {
  if (!instance) {
    instance = new PlaceholderCodeLensProvider()
    languages.registerCodeLensProvider('*', instance)
  }

  return {
    append,
    remove,
    cleanAll,
  }
}
