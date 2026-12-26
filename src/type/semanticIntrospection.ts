/** @category Introspection */

import { isPromise } from '../jsutils/isPromise.ts';
import type { PromiseOrValue } from '../jsutils/PromiseOrValue.ts';

import { GraphQLError } from '../error/GraphQLError.ts';

import { resolveSchemaCoordinate } from '../utilities/resolveSchemaCoordinate.ts';

import type {
  GraphQLArgument,
  GraphQLEnumValue,
  GraphQLInputField,
  GraphQLNamedType,
} from './definition.ts';
import {
  GraphQLField,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLUnionType,
  isEnumValue,
  isField,
  isType,
} from './definition.ts';
import type { GraphQLDirective } from './directives.ts';
import { isDirective } from './directives.ts';
import {
  __Directive,
  __EnumValue,
  __Field,
  __InputValue,
  __Type,
} from './introspection.ts';
import { GraphQLFloat, GraphQLInt, GraphQLString } from './scalars.ts';
import type { GraphQLSchema } from './schema.ts';
import { getPathsToRoot, searchSchemaLexically } from './schemaSearch.ts';

/** One ranked match returned by a schema search function. */
export interface SchemaSearchMatch {
  /** Schema coordinate of the matched definition. */
  coordinate: string;
  /** Relevance in the range [0, 1], where 1 is the most relevant. */
  score: number;
}

/**
 * Ranks the definitions of a schema against a natural language query. Matches
 * must be ordered by descending score, and `limit` is the number of matches
 * needed to fill the requested page.
 */
export type SchemaSearchFn = (
  schema: GraphQLSchema,
  query: string,
  limit: number,
) => PromiseOrValue<ReadonlyArray<SchemaSearchMatch>>;

/** Options for experimental semantic introspection. */
export interface SemanticIntrospectionOptions {
  /** Replaces the built-in lexical search, for example with a vector index. */
  search?: SchemaSearchFn | undefined;
}

type SchemaDefinitionValue =
  | GraphQLNamedType
  | GraphQLField<unknown, unknown>
  | GraphQLArgument
  | GraphQLInputField
  | GraphQLEnumValue
  | GraphQLDirective;

/**
 * Any schema definition that a schema coordinate can identify.
 * @internal
 */
export const __SchemaDefinition: GraphQLUnionType = new GraphQLUnionType({
  name: '__SchemaDefinition',
  description:
    'Any schema definition that can be found by semantic introspection.',
  types: () => [__Type, __Field, __InputValue, __EnumValue, __Directive],
  resolveType(value) {
    if (isType(value)) {
      return '__Type';
    }
    if (isField(value)) {
      return '__Field';
    }
    if (isEnumValue(value)) {
      return '__EnumValue';
    }
    return isDirective(value) ? '__Directive' : '__InputValue';
  },
});

interface SearchResult extends SchemaSearchMatch {
  definition: SchemaDefinitionValue;
  cursor: string;
}

/**
 * A schema definition matched by `__search`.
 * @internal
 */
export const __SearchResult: GraphQLObjectType = new GraphQLObjectType<
  SearchResult,
  unknown
>({
  name: '__SearchResult',
  description: 'Represents a schema definition matched by semantic search.',
  fields: {
    coordinate: {
      description: 'Schema coordinate identifying the matched definition.',
      type: new GraphQLNonNull(GraphQLString),
    },
    definition: {
      description: 'The matched schema definition.',
      type: new GraphQLNonNull(__SchemaDefinition),
    },
    pathsToRoot: {
      description:
        'Paths of schema coordinates from a root field to the matched definition. Not guaranteed to be exhaustive.',
      type: new GraphQLNonNull(
        new GraphQLList(
          new GraphQLNonNull(
            new GraphQLList(new GraphQLNonNull(GraphQLString)),
          ),
        ),
      ),
      resolve: ({ coordinate }, _args, _context, { schema }) =>
        getPathsToRoot(schema, coordinate),
    },
    score: {
      description:
        'Relevance score for the match, in the range [0, 1], where 1 is the most relevant.',
      type: GraphQLFloat,
    },
    cursor: {
      description:
        'Opaque pagination cursor. Pass it as `after` to continue after this result.',
      type: new GraphQLNonNull(GraphQLString),
    },
  },
});

function resolveDefinition(
  schema: GraphQLSchema,
  coordinate: string,
): SchemaDefinitionValue {
  const element = resolveSchemaCoordinate(schema, coordinate);
  switch (element?.kind) {
    case 'NamedType':
      return element.type;
    case 'Field':
      return element.field;
    case 'InputField':
      return element.inputField;
    case 'EnumValue':
      return element.enumValue;
    case 'FieldArgument':
      return element.fieldArgument;
    case 'Directive':
      return element.directive;
    case 'DirectiveArgument':
      return element.directiveArgument;
    case undefined:
      throw new GraphQLError(
        `Schema coordinate "${coordinate}" does not exist in the schema.`,
      );
  }
}

/**
 * The `__definitions` meta field: looks up definitions by coordinate.
 * @internal
 */
export const DefinitionsMetaFieldDef: GraphQLField<unknown, unknown> =
  new GraphQLField<unknown, unknown>(undefined, '__definitions', {
    type: new GraphQLNonNull(
      new GraphQLList(new GraphQLNonNull(__SchemaDefinition)),
    ),
    description:
      'Resolves schema definitions by their schema coordinates, in the order given.',
    args: {
      coordinates: {
        type: new GraphQLNonNull(
          new GraphQLList(new GraphQLNonNull(GraphQLString)),
        ),
      },
    },
    resolve: (_source, { coordinates }, _context, { schema }) =>
      coordinates.map((coordinate: string) =>
        resolveDefinition(schema, coordinate),
      ),
  });

/**
 * The `__search` meta field: finds definitions by natural language.
 * @internal
 */
export const SearchMetaFieldDef: GraphQLField<unknown, unknown> =
  new GraphQLField<unknown, unknown>(undefined, '__search', {
    type: new GraphQLNonNull(
      new GraphQLList(new GraphQLNonNull(__SearchResult)),
    ),
    description:
      'Search the schema for capabilities matching the provided query, most relevant first.',
    args: {
      query: {
        description: 'Natural language query or search term.',
        type: new GraphQLNonNull(GraphQLString),
      },
      first: {
        description: 'Maximum number of results to return.',
        type: new GraphQLNonNull(GraphQLInt),
        default: { value: 10 },
      },
      after: {
        description: 'Return only results after this cursor.',
        type: GraphQLString,
      },
      minScore: {
        description: 'Return only results with at least this score.',
        type: GraphQLFloat,
      },
    },
    resolve(_source, { query, first, after, minScore }, _context, { schema }) {
      if (first < 0) {
        throw new GraphQLError('Argument "first" must not be negative.');
      }
      const start = after == null ? 0 : parseCursor(after);
      const toPage = (matches: ReadonlyArray<SchemaSearchMatch>) =>
        matches
          .map((match, index) => ({ ...match, cursor: `v1:${index + 1}` }))
          .slice(start, start + first)
          .filter(({ score }) => minScore == null || score >= minScore)
          .map((match) => ({
            ...match,
            definition: resolveDefinition(schema, match.coordinate),
          }));

      const search =
        schema.semanticIntrospection?.search ?? searchSchemaLexically;
      const matches = search(schema, query, start + first);
      return isPromise(matches) ? matches.then(toPage) : toPage(matches);
    },
  });

function parseCursor(cursor: string): number {
  const position = /^v1:(\d{1,9})$/.exec(cursor)?.[1];
  if (position === undefined) {
    throw new GraphQLError('Argument "after" is not a cursor from `__search`.');
  }
  return Number(position);
}
