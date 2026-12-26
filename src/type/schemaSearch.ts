import type {
  GraphQLArgument,
  GraphQLNamedType,
  GraphQLType,
} from './definition.ts';
import {
  getNamedType,
  isAbstractType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isObjectType,
} from './definition.ts';
import { isIntrospectionType } from './introspection.ts';
import type { GraphQLSchema } from './schema.ts';
import type { SchemaSearchMatch } from './semanticIntrospection.ts';

// Built-in search and path finding for semantic introspection. The index is
// plain BM25 over names and descriptions: no model, network or dependency.

const MAX_PATHS = 3;
const K1 = 1.2;
const B = 0.5;
const STOP_WORDS = new Set(
  'a all an and are as at by do does each for from get give has have how i in is it its list me my of on or show that the their them these this to was what when where which who with'.split(
    ' ',
  ),
);

interface SchemaIndex {
  coordinates: ReadonlyArray<string>;
  lengths: ReadonlyArray<number>;
  averageLength: number;
  /** For each term, document number and weighted frequency. */
  postings: Map<string, Map<number, number>>;
}

type Paths = ReadonlyArray<ReadonlyArray<string>>;

const indexes = new WeakMap<GraphQLSchema, SchemaIndex>();
const typePaths = new WeakMap<GraphQLSchema, Map<GraphQLNamedType, Paths>>();

function tokenize(text: string): Array<string> {
  const words = text
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z]+|\d+/g);
  return (words ?? []).filter((word) => !STOP_WORDS.has(word)).map(stem);
}

function stem(word: string): string {
  if (word.length < 4) {
    return word;
  }
  if (word.endsWith('ies')) {
    return word.slice(0, -3) + 'y';
  }
  const singular = /[^su]s$/.test(word) ? word.slice(0, -1) : word;
  const base = singular.replace(/(ed|ing)$/, '');
  return (base.length >= 4 ? base : singular).replace(/e$/, '');
}

function buildIndex(schema: GraphQLSchema): SchemaIndex {
  const coordinates: Array<string> = [];
  const lengths: Array<number> = [];
  const postings: SchemaIndex['postings'] = new Map();

  function add(
    coordinate: string,
    parts: ReadonlyArray<[text: string | null | undefined, weight: number]>,
  ) {
    const id = coordinates.push(coordinate) - 1;
    let length = 0;
    for (const [text, weight] of parts) {
      for (const term of tokenize(text ?? '')) {
        let posting = postings.get(term);
        if (posting === undefined) {
          postings.set(term, (posting = new Map()));
        }
        posting.set(id, (posting.get(id) ?? 0) + weight);
        length += weight;
      }
    }
    lengths.push(length);
  }

  const addArgs = (
    owner: string,
    ownerName: string,
    args: ReadonlyArray<GraphQLArgument>,
  ) => {
    for (const arg of args) {
      add(`${owner}(${arg.name}:)`, [
        [arg.name, 2],
        [ownerName, 1],
        [arg.description, 1],
      ]);
    }
  };

  for (const type of Object.values(schema.getTypeMap())) {
    if (isIntrospectionType(type)) {
      continue;
    }
    add(type.name, [
      [type.name, 3],
      [type.description, 1],
    ]);
    if (isObjectType(type) || isInterfaceType(type)) {
      for (const field of Object.values(type.getFields())) {
        const coordinate = `${type.name}.${field.name}`;
        add(coordinate, [
          [field.name, 3],
          [type.name, 2],
          [getNamedType(field.type).name, 1],
          [field.description, 1],
        ]);
        addArgs(coordinate, field.name, field.args);
      }
    } else if (isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) {
        add(`${type.name}.${field.name}`, [
          [field.name, 2],
          [type.name, 1],
          [field.description, 1],
        ]);
      }
    } else if (isEnumType(type)) {
      for (const value of type.getValues()) {
        add(`${type.name}.${value.name}`, [
          [value.name, 2],
          [type.name, 1],
          [value.description, 1],
        ]);
      }
    }
  }
  for (const directive of schema.getDirectives()) {
    add(`@${directive.name}`, [
      [directive.name, 3],
      [directive.description, 1],
    ]);
    addArgs(`@${directive.name}`, directive.name, directive.args);
  }

  const total = lengths.reduce((sum, length) => sum + length, 0);
  return {
    coordinates,
    lengths,
    averageLength: total / lengths.length,
    postings,
  };
}

/**
 * Scores are the share of the best possible BM25 score for the query, so they
 * are always in the range [0, 1] and comparable between queries.
 * @internal
 */
export function searchSchemaLexically(
  schema: GraphQLSchema,
  query: string,
  limit: number,
): ReadonlyArray<SchemaSearchMatch> {
  let index = indexes.get(schema);
  if (index === undefined) {
    indexes.set(schema, (index = buildIndex(schema)));
  }
  const { coordinates, lengths, averageLength, postings } = index;

  const scores = new Map<number, number>();
  let best = 0;
  for (const term of new Set(tokenize(query))) {
    const posting = postings.get(term);
    const count = posting?.size ?? 0;
    const idf = Math.log(
      1 + (coordinates.length - count + 0.5) / (count + 0.5),
    );
    best += idf * (K1 + 1);
    for (const [id, frequency] of posting ?? []) {
      const norm = K1 * (1 - B + (B * lengths[id]) / averageLength);
      const score = (idf * frequency * (K1 + 1)) / (frequency + norm);
      scores.set(id, (scores.get(id) ?? 0) + score);
    }
  }

  return [...scores]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, limit)
    .map(([id, score]) => ({
      coordinate: coordinates[id],
      score: score / best,
    }));
}

/**
 * Finds up to three short paths from a root field to a definition.
 * @internal
 */
export function getPathsToRoot(
  schema: GraphQLSchema,
  coordinate: string,
): Paths {
  let paths = typePaths.get(schema);
  if (paths === undefined) {
    typePaths.set(schema, (paths = findTypePaths(schema)));
  }

  const [, typeName, memberName, argName] =
    /^(\w+)(?:\.(\w+))?(?:\((\w+):\))?$/.exec(coordinate) ?? [];
  const type = typeName === undefined ? undefined : schema.getType(typeName);
  if (type == null) {
    return []; // Directives are not reached through fields.
  }
  const suffix =
    memberName === undefined
      ? [typeName]
      : argName === undefined
        ? [coordinate]
        : [`${typeName}.${memberName}`, coordinate];
  return (paths.get(type) ?? []).map((path) =>
    path.length === 0 && memberName === undefined ? path : [...path, ...suffix],
  );
}

// Breadth first, so the shortest paths are found first and cycles end.
function findTypePaths(schema: GraphQLSchema): Map<GraphQLNamedType, Paths> {
  const found = new Map<GraphQLNamedType, Array<ReadonlyArray<string>>>();
  const queue: Array<GraphQLNamedType> = [];

  function reach(type: GraphQLType, path: ReadonlyArray<string>) {
    const namedType = getNamedType(type);
    const paths = found.get(namedType);
    if (paths === undefined) {
      found.set(namedType, [path]);
      queue.push(namedType);
    } else if (paths.length < MAX_PATHS) {
      paths.push(path);
    }
    if (isAbstractType(namedType)) {
      for (const possibleType of schema.getPossibleTypes(namedType)) {
        if (!found.get(possibleType)?.includes(path)) {
          reach(possibleType, path);
        }
      }
    }
  }

  for (const rootType of [
    schema.getQueryType(),
    schema.getMutationType(),
    schema.getSubscriptionType(),
  ]) {
    if (rootType != null) {
      reach(rootType, []);
    }
  }
  for (const type of queue) {
    // The shortest path is enough to continue from.
    const [path] = found.get(type) as [ReadonlyArray<string>];
    if (isObjectType(type) || isInterfaceType(type)) {
      for (const field of Object.values(type.getFields())) {
        const fieldPath = [...path, `${type.name}.${field.name}`];
        for (const arg of field.args) {
          reach(arg.type, [
            ...fieldPath,
            `${type.name}.${field.name}(${arg.name}:)`,
          ]);
        }
        reach(field.type, fieldPath);
      }
    } else if (isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) {
        reach(field.type, [...path, `${type.name}.${field.name}`]);
      }
    }
  }
  return found;
}
