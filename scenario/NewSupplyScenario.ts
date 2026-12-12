import { expect } from 'chai';
import { CometContext, scenario } from './context/CometContext';
import { healthyBaseAmount } from './utils/healthyAmount';
import { MAX_ASSETS } from './utils';

/*//////////////////////////////////////////////////////////////
                            BASE TOKEN
//////////////////////////////////////////////////////////////*/

scenario(
  'Comet#supply > base > base token can be supplied',
  {
    filter: async (ctx: CometContext) => {
      const { pauses } = await ctx.getMarketState();
      return !pauses.supply && !pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());
    const amount = await healthyBaseAmount(context);

    await context.sourceTokens(amount, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    const walletBefore = await baseToken.balanceOf(albert.address);
    const cometBalanceBefore = (await comet.balanceOf(albert.address)).toBigInt();

    const txn = await albert.supplyAsset({ asset: baseToken.address, amount });

    expect(await baseToken.balanceOf(albert.address)).to.be.lessThan(walletBefore);
    expect((await comet.balanceOf(albert.address)).toBigInt()).to.be.greaterThan(cometBalanceBefore);

    return txn;
  }
);

scenario(
  'Comet#supply > base > supply is paused, revert when supply',
  {
    filter: async (ctx: CometContext) => (await ctx.getMarketState()).pauses.supply,
  },
  async ({ comet, actors }, context) => {
    const { albert } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());

    await context.sourceTokens(1n, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    await expect(comet.connect(albert.signer).supply(baseToken.address, 1n)).to.be.revertedWithCustomError(
      comet,
      'Paused'
    );
  }
);

scenario(
  'Comet#supply > base > base supply is paused, revert when supply',
  {
    filter: async (ctx: CometContext) => {
      const { pauses } = await ctx.getMarketState();
      return !pauses.supply && pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());

    await context.sourceTokens(1n, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    await expect(comet.connect(albert.signer).supply(baseToken.address, 1n)).to.be.revertedWithCustomError(
      comet,
      'BaseSupplyPaused'
    );
  }
);

/*//////////////////////////////////////////////////////////////
                            COLLATERALS
//////////////////////////////////////////////////////////////*/

// One set of scenarios per asset index. Their filters do not overlap and follow the order Comet checks in:
// supply pause, collateral supply pause, this asset's supply pause, then the supply cap. Indices past the market's
// last asset match none of them.
for (let offset = 0; offset < MAX_ASSETS; offset++) {
  scenario(
    `Comet#supply > collateral ${offset} > collateral can be supplied`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        const collateral = collaterals[offset];
        return (
          collateral !== undefined &&
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateral.supplyPaused &&
          collateral.capRoom > 0n &&
          collateral.capRoom >= collateral.healthyAmount
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset, healthyAmount } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(healthyAmount, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      const walletBefore = await collateral.balanceOf(albert.address);
      const cometBalanceBefore = (await comet.collateralBalanceOf(albert.address, asset)).toBigInt();

      const txn = await albert.supplyAsset({ asset, amount: healthyAmount });

      expect(await collateral.balanceOf(albert.address)).to.be.lessThan(walletBefore);
      expect((await comet.collateralBalanceOf(albert.address, asset)).toBigInt()).to.be.greaterThan(cometBalanceBefore);

      return txn;
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply cap is almost reached, user can fill the rest of the cap`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        const collateral = collaterals[offset];
        return (
          collateral !== undefined &&
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateral.supplyPaused &&
          collateral.capRoom > 0n &&
          collateral.capRoom < collateral.healthyAmount
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset, capRoom, supplyCap } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(capRoom, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      const txn = await albert.supplyAsset({ asset, amount: capRoom });

      expect((await comet.totalsCollateral(asset)).totalSupplyAsset.toBigInt()).to.equal(supplyCap);

      return txn;
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply cap is 0, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        const collateral = collaterals[offset];
        return (
          collateral !== undefined &&
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateral.supplyPaused &&
          collateral.supplyCap === 0n
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      // Comet takes the tokens before it checks the cap, so the user needs them
      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(
        comet,
        'SupplyCapExceeded'
      );
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply cap is full, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        const collateral = collaterals[offset];
        return (
          collateral !== undefined &&
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateral.supplyPaused &&
          collateral.supplyCap > 0n &&
          collateral.capRoom === 0n
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      // Comet takes the tokens before it checks the cap, so the user needs them
      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(
        comet,
        'SupplyCapExceeded'
      );
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply is paused, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        return collaterals[offset] !== undefined && pauses.supply;
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(comet, 'Paused');
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > collateral supply is paused, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        return collaterals[offset] !== undefined && !pauses.supply && pauses.collateralSupply;
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(
        comet,
        'CollateralSupplyPaused'
      );
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > collateral asset supply is paused, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const { pauses, collaterals } = await ctx.getMarketState();
        const collateral = collaterals[offset];
        return collateral !== undefined && !pauses.supply && !pauses.collateralSupply && collateral.supplyPaused;
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = (await context.getMarketState()).collaterals[offset];
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n))
        .to.be.revertedWithCustomError(comet, 'CollateralAssetSupplyPaused')
        .withArgs(offset);
    }
  );
}
