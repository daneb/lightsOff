/** Widely used npm package names, checked for look-alikes. Order matters: the first match is reported. */
export const POPULAR: readonly string[] = Object.freeze(
  (
    'react react-dom preact vue svelte angular next nuxt gatsby remix astro solid-js redux react-redux zustand mobx ' +
    'jotai recoil immer express fastify koa hapi connect body-parser cors helmet morgan multer passport cookie-parser ' +
    'express-session socket.io ws axios node-fetch undici got superagent request cross-fetch isomorphic-fetch form-data ' +
    'qs lodash underscore ramda rxjs async bluebird moment dayjs date-fns luxon uuid nanoid classnames clsx typescript ' +
    'webpack rollup esbuild vite vitest parcel babel eslint prettier jest mocha chai sinon cypress playwright puppeteer ' +
    'ts-node ts-jest nodemon concurrently cross-env rimraf husky lint-staged turbo lerna chalk commander yargs inquirer ' +
    'ora debug dotenv minimist glob minimatch semver picocolors colors execa shelljs chokidar fs-extra mkdirp mongoose ' +
    'mongodb mysql mysql2 postgres redis ioredis sequelize typeorm prisma knex sqlite3 better-sqlite3 graphql ' +
    'jsonwebtoken bcrypt bcryptjs crypto-js validator joi yup zod ajv tailwindcss postcss autoprefixer sass ' +
    'styled-components bootstrap jquery three chart.js marked cheerio jsdom handlebars mustache winston pino bunyan ' +
    'nodemailer stripe firebase openai langchain sharp canvas electron tslib core-js'
  ).split(' '),
);
