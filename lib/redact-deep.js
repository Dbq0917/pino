'use strict'

const hasOwn = Object.prototype.hasOwnProperty
const rx = /[^.[\]]+|\[([^[\]]*?)\]/g

function recursiveName (path) {
  rx.lastIndex = 0

  const parts = []
  let match
  while ((match = rx.exec(path)) !== null) {
    parts.push(match[1] !== undefined
      ? match[1].replace(/^(?:"|'|`)(.*)(?:"|'|`)$/, '$1')
      : match[0])
  }

  if (parts.length < 2 || parts[parts.length - 1] === '*') {
    return null
  }

  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] !== '*') {
      return null
    }
  }

  return parts[parts.length - 1]
}

function validatePaths (paths) {
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') {
      throw new Error('Paths must be (non-empty) strings')
    }

    if (path.includes('..') || path.includes(',')) {
      throw new Error(`Invalid redaction path (${path})`)
    }

    let bracketCount = 0
    let inQuotes = false
    let quoteChar = ''

    for (let i = 0; i < path.length; i++) {
      const char = path[i]

      if ((char === '"' || char === "'") && bracketCount > 0) {
        if (inQuotes === false) {
          inQuotes = true
          quoteChar = char
        } else if (char === quoteChar) {
          inQuotes = false
          quoteChar = ''
        }
      } else if (char === '[' && inQuotes === false) {
        bracketCount++
      } else if (char === ']' && inQuotes === false) {
        bracketCount--
        if (bracketCount < 0) {
          throw new Error(`Invalid redaction path (${path})`)
        }
      }
    }

    if (bracketCount !== 0) {
      throw new Error(`Invalid redaction path (${path})`)
    }
  }
}

function restoreChanges (changes) {
  for (let i = changes.length - 3; i >= 0; i -= 3) {
    const source = changes[i]
    const key = changes[i + 1]
    source[key] = changes[i + 2]
  }
}

function cloneShallow (source) {
  const cloned = Array.isArray(source)
    ? []
    : Object.create(Object.getPrototypeOf(source))

  for (const key in source) {
    if (hasOwn.call(source, key)) {
      cloned[key] = source[key]
    }
  }

  return cloned
}

function cloneForWrite (source, ancestors, clones) {
  if (clones.map === null) {
    clones.map = new WeakMap()
  }

  let cloned = clones.map.get(source)
  if (cloned === undefined) {
    cloned = cloneShallow(source)
    clones.map.set(source, cloned)
  }

  if (ancestors[ancestors.length - 1] === source) {
    ancestors[ancestors.length - 1] = cloned
  }

  return cloned
}

function walk (source, names, censor, changes, ancestors, path, clones) {
  if (clones.map !== null && clones.map.has(source)) {
    return clones.map.get(source)
  }

  if (ancestors.indexOf(source) !== -1) {
    return source
  }

  ancestors.push(source)

  for (const key in source) {
    if (hasOwn.call(source, key) === false) {
      continue
    }

    const value = source[key]
    if (path !== null) {
      path.push(key)
    }

    if (names.has(key)) {
      if (Object.isExtensible(source) === false) {
        source = cloneForWrite(source, ancestors, clones)
      }

      const censored = typeof censor === 'function'
        ? censor(value, path.slice())
        : censor

      changes.push(source, key, value)
      if (censored === undefined) {
        delete source[key]
      } else {
        source[key] = censored
      }
    } else if (
      value !== null &&
      typeof value === 'object' &&
      ArrayBuffer.isView(value) === false &&
      (value instanceof Date) === false
    ) {
      const redacted = walk(value, names, censor, changes, ancestors, path, clones)
      if (redacted !== value) {
        if (Object.isExtensible(source) === false) {
          source = cloneForWrite(source, ancestors, clones)
        }
        source[key] = redacted
      }
    }

    if (path !== null) {
      path.pop()
    }
  }

  ancestors.pop()
  return source
}

function apply (value, path, names, censor, changes) {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof Date) {
    return value
  }

  return walk(value, names, censor, changes, [], path, { map: null })
}

function clone (value, seen) {
  if (value === null || typeof value !== 'object') {
    return value
  }

  if (ArrayBuffer.isView(value)) {
    return value
  }

  if (value instanceof Date) {
    return new Date(value.getTime())
  }

  if (seen.has(value)) {
    return seen.get(value)
  }

  const cloned = Array.isArray(value)
    ? []
    : Object.create(Object.getPrototypeOf(value))

  seen.set(value, cloned)

  for (const key in value) {
    if (hasOwn.call(value, key)) {
      cloned[key] = clone(value[key], seen)
    }
  }

  return cloned
}

function createDeepRedactor (names, censor, serialize) {
  const nameSet = new Set(names)
  const censorIsFunction = typeof censor === 'function'

  return {
    names: nameSet,

    top (value, key) {
      return serialize(censorIsFunction ? censor(value, [key]) : censor)
    },

    stringify (value, key, stringifier, stringify, stringifySafe) {
      const changes = []
      const path = censorIsFunction ? [key] : null

      try {
        const redacted = apply(value, path, nameSet, censor, changes)
        return (stringifier || stringify)(redacted, stringifySafe)
      } finally {
        restoreChanges(changes)
      }
    },

    format (value, redact) {
      const changes = []
      const path = censorIsFunction ? [] : null

      try {
        const redacted = apply(value, path, nameSet, censor, changes)
        return redact(redacted)
      } finally {
        restoreChanges(changes)
      }
    },

    formatClone (value, redact) {
      const changes = []
      const path = censorIsFunction ? [] : null
      const cloned = clone(value, new WeakMap())

      apply(cloned, path, nameSet, censor, changes)
      return redact(cloned)
    }
  }
}

module.exports = createDeepRedactor
module.exports.recursiveName = recursiveName
module.exports.validatePaths = validatePaths
module.exports.rx = rx
