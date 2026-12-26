import { describe, it } from 'node:test';

import { expect } from 'chai';

import { expectJSON } from '../../__testUtils__/expectJSON.ts';

import { parse } from '../../language/parser.ts';

import { NoSchemaIntrospectionCustomRule } from '../../validation/rules/custom/NoSchemaIntrospectionCustomRule.ts';
import { MaxIntrospectionDepthRule } from '../../validation/rules/MaxIntrospectionDepthRule.ts';
import { validate } from '../../validation/validate.ts';

import { buildSchema } from '../../utilities/buildASTSchema.ts';
import { buildClientSchema } from '../../utilities/buildClientSchema.ts';
import { extendSchema } from '../../utilities/extendSchema.ts';
import { introspectionFromSchema } from '../../utilities/introspectionFromSchema.ts';
import { printSchema } from '../../utilities/printSchema.ts';

import { graphql, graphqlSync } from '../../graphql.ts';

import { GraphQLSchema } from '../schema.ts';
import { getPathsToRoot } from '../schemaSearch.ts';
import type { SemanticIntrospectionOptions } from '../semanticIntrospection.ts';

const plainSchema = buildSchema(`
  """Marks a field as costly to resolve."""
  directive @expensive("Points charged for the field." points: Int) on FIELD_DEFINITION

  type Query {
    "Retrieve a user by their email address"
    userByEmail(email: String!): User
    users(filter: UserFilter): [User!]!
    node(id: ID!): Node
    search: [SearchItem!]!
  }

  type Mutation {
    "Create a new post"
    createPost(input: PostInput!): Post
  }

  input PostInput {
    title: String!
    status: PostStatus
  }

  input UserFilter { and: [UserFilter!] nameContains: String }

  enum PostStatus {
    "Visible to everyone"
    PUBLISHED
    DRAFT
  }

  interface Node { id: ID! }
  union SearchItem = Post | Tag

  type User implements Node {
    id: ID!
    "The user's email address"
    email: String!
    friends: [User!]!
    posts: [Post!]!
  }

  type Post implements Node { id: ID! title: String! author: User! }
  type Tag { label: String! }
  type Orphan { value: String }
`);

function enable(options: SemanticIntrospectionOptions = {}): GraphQLSchema {
  return new GraphQLSchema({
    ...plainSchema.toConfig(),
    experimentalSemanticIntrospection: options,
  });
}

const schema = enable();

function coordinates(source: string, target = schema): Array<string> {
  const result = graphqlSync({ schema: target, source });
  expect(result.errors).to.equal(undefined);
  return (result.data?.__search as Array<{ coordinate: string }>).map(
    ({ coordinate }) => coordinate,
  );
}

describe('Semantic introspection', () => {
  it('is off by default', () => {
    expect(plainSchema.getType('__SearchResult')).to.equal(undefined);
    expectJSON(
      graphqlSync({
        schema: plainSchema,
        source: '{ __search(query: "user") { coordinate } }',
      }),
    ).toDeepNestedProperty(
      'errors[0].message',
      'Cannot query field "__search" on type "Query". Did you mean "search"?',
    );
    expectJSON(
      graphqlSync({
        schema: plainSchema,
        source: '{ __definitions(coordinates: ["User"]) { __typename } }',
      }),
    ).toDeepNestedProperty(
      'errors[0].message',
      'Cannot query field "__definitions" on type "Query".',
    );
  });

  it('answers the example from the proposal', () => {
    const { data, errors } = graphqlSync({
      schema,
      source: `{
        __search(query: "Find a user by their email address", first: 3) {
          coordinate
          score
          pathsToRoot
          definition { __typename ... on __Field { name args { name } } }
        }
      }`,
    });
    expect(errors).to.equal(undefined);
    const results = data?.__search as ReadonlyArray<any>;
    expect(results.map(({ coordinate }) => coordinate)).to.include(
      'User.email',
    );
    const match = results.find(
      ({ coordinate }) => coordinate === 'Query.userByEmail',
    );
    expectJSON(match.pathsToRoot).toDeepEqual([['Query.userByEmail']]);
    expectJSON(match.definition).toDeepEqual({
      __typename: '__Field',
      name: 'userByEmail',
      args: [{ name: 'email' }],
    });
    expect(results[0].score).to.be.within(match.score, 1);
  });

  it('pages through all results without gaps or repeats', () => {
    const all = coordinates(
      '{ __search(query: "user", first: 100) { coordinate } }',
    );
    const seen: Array<string> = [];
    let after = 'null';
    for (;;) {
      const page = graphqlSync({
        schema,
        source: `{ __search(query: "user", first: 2, after: ${after}) { coordinate cursor } }`,
      }).data?.__search as Array<{ coordinate: string; cursor: string }>;
      seen.push(...page.map(({ coordinate }) => coordinate));
      if (page.length < 2) {
        break;
      }
      after = JSON.stringify(page[1].cursor);
    }
    expect(seen).to.deep.equal(all);
    expect(new Set(seen).size).to.equal(all.length);
  });

  it('honors minScore and finds nothing for unknown or empty words', () => {
    const some =
      '{ __search(query: "user email", minScore: 0.5) { coordinate } }';
    const every =
      '{ __search(query: "user email", first: 100) { coordinate } }';
    expect(coordinates(some).length).to.be.lessThan(coordinates(every).length);
    expect(coordinates(some)).to.include('Query.userByEmail');
    expect(
      coordinates('{ __search(query: "zebra") { coordinate } }'),
    ).to.deep.equal([]);
    expect(coordinates('{ __search(query: "") { coordinate } }')).to.deep.equal(
      [],
    );
    expect(
      coordinates('{ __search(query: "user", first: 0) { coordinate } }'),
    ).to.deep.equal([]);
  });

  it('matches word forms', () => {
    expect(
      coordinates('{ __search(query: "publishing") { coordinate } }'),
    ).to.include('PostStatus.PUBLISHED');
    expect(
      coordinates('{ __search(query: "queries statuses") { coordinate } }'),
    ).to.include('PostStatus');
  });

  it('never returns the introspection types', () => {
    const found = coordinates(
      '{ __search(query: "type field directive schema", first: 100) { coordinate } }',
    );
    expect(
      found.filter((coordinate) => coordinate.startsWith('__')),
    ).to.deep.equal([]);
  });

  it('reports a bad cursor and a negative page size', () => {
    for (const [args, message] of [
      ['after: "nope"', 'Argument "after" is not a cursor from `__search`.'],
      ['first: -1', 'Argument "first" must not be negative.'],
    ]) {
      expectJSON(
        graphqlSync({
          schema,
          source: `{ __search(query: "user", ${args}) { coordinate } }`,
        }),
      ).toDeepNestedProperty('errors[0].message', message);
    }
  });

  it('resolves every kind of definition in the order given', () => {
    const list = [
      'PostStatus.DRAFT',
      'Query.userByEmail',
      'User',
      'Query.userByEmail(email:)',
      'PostInput.title',
      '@expensive',
      '@expensive(points:)',
    ];
    expectJSON(
      graphqlSync({
        schema,
        source: `query ($list: [String!]!) {
          __definitions(coordinates: $list) {
            __typename
            ... on __Type { typeName: name }
            ... on __Field { name }
            ... on __InputValue { name }
            ... on __EnumValue { name }
            ... on __Directive { name }
          }
        }`,
        variableValues: { list },
      }),
    ).toDeepEqual({
      data: {
        __definitions: [
          { __typename: '__EnumValue', name: 'DRAFT' },
          { __typename: '__Field', name: 'userByEmail' },
          { __typename: '__Type', typeName: 'User' },
          { __typename: '__InputValue', name: 'email' },
          { __typename: '__InputValue', name: 'title' },
          { __typename: '__Directive', name: 'expensive' },
          { __typename: '__InputValue', name: 'points' },
        ],
      },
    });
  });

  it('names a coordinate that does not exist', () => {
    expectJSON(
      graphqlSync({
        schema,
        source:
          '{ __definitions(coordinates: ["User.missing"]) { __typename } }',
      }),
    ).toDeepNestedProperty(
      'errors[0].message',
      'Schema coordinate "User.missing" does not exist in the schema.',
    );
  });

  it('finds paths through arguments, inputs, interfaces and unions', () => {
    const paths = (coordinate: string) => getPathsToRoot(schema, coordinate);
    expect(paths('Query')).to.deep.equal([[]]);
    expect(paths('User.email')).to.deep.include([
      'Query.userByEmail',
      'User.email',
    ]);
    expect(paths('User.email').length).to.equal(3);
    expect(paths('Tag.label')).to.deep.equal([['Query.search', 'Tag.label']]);
    expect(paths('User')).to.deep.include(['Query.node', 'User']);
    expect(paths('Query.userByEmail(email:)')).to.deep.equal([
      ['Query.userByEmail', 'Query.userByEmail(email:)'],
    ]);
    expect(paths('PostStatus.DRAFT')).to.deep.equal([
      [
        'Mutation.createPost',
        'Mutation.createPost(input:)',
        'PostInput.status',
        'PostStatus.DRAFT',
      ],
    ]);
    expect(paths('Orphan.value')).to.deep.equal([]);
    expect(paths('@expensive')).to.deep.equal([]);
  });

  it('accepts another search function, including an async one', async () => {
    const matches = [
      { coordinate: 'User', score: 0.9 },
      { coordinate: 'Post', score: 0.4 },
    ];
    const calls: Array<unknown> = [];
    const custom = enable({
      search: (_schema, query, limit) => {
        calls.push([query, limit]);
        return Promise.resolve(matches);
      },
    });
    expectJSON(
      await graphql({
        schema: custom,
        source:
          '{ __search(query: "people", first: 1, after: "v1:1") { coordinate score } }',
      }),
    ).toDeepEqual({ data: { __search: [{ coordinate: 'Post', score: 0.4 }] } });
    expect(calls).to.deep.equal([['people', 2]]);
  });

  it('is covered by the introspection validation rules', () => {
    const deep = '{ fields { type { fields { type { fields { name } } } } } }';
    for (const field of [
      `__definitions(coordinates: ["User"]) { ... on __Type ${deep} }`,
      `__search(query: "user") { definition { ... on __Type ${deep} } }`,
    ]) {
      const document = parse(`{ ${field} }`);
      expect(
        validate(schema, document, [MaxIntrospectionDepthRule]).length,
      ).to.equal(1);
      expect(
        validate(schema, document, [NoSchemaIntrospectionCustomRule]),
      ).to.not.deep.equal([]);
    }
  });

  it('finds fields added by a schema extension', () => {
    const extended = extendSchema(
      schema,
      parse('extend type Query { products: [String] }'),
    );
    expect(
      coordinates('{ __search(query: "products") { coordinate } }', extended),
    ).to.include('Query.products');
  });

  it('keeps printed and rebuilt schemas unchanged', () => {
    expect(printSchema(schema)).to.equal(printSchema(plainSchema));
    const client = buildClientSchema(introspectionFromSchema(schema));
    expect(printSchema(client)).to.equal(printSchema(plainSchema));
    const copy = new GraphQLSchema(schema.toConfig());
    expect(
      coordinates('{ __search(query: "tag") { coordinate } }', copy),
    ).to.include('Tag');
  });
});
