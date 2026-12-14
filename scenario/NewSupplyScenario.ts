import { expect } from 'chai';
import { CometContext, scenario } from './context/CometContext';
import { healthySupplyBaseAmount } from './utils/healthyAmount';
import { MAX_ASSETS } from './utils';
import { getCollateralPausesState, getCollateralSupplyState, getPausesState } from './utils/marketState';

/*//////////////////////////////////////////////////////////////
                            BASE TOKEN
//////////////////////////////////////////////////////////////*/

scenario(
  'Comet#supply > base > base token can be supplied',
  {
    filter: async (ctx: CometContext) => {
      const pauses = await getPausesState(ctx);
      return !pauses.supply && !pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());
    const supplyAmount = await healthySupplyBaseAmount(context);

    await context.sourceTokens(supplyAmount, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    const erc20BalanceBefore = await baseToken.balanceOf(albert.address);
    const cometBalanceBefore = await comet.balanceOf(albert.address);

    const supplyTx = await (await comet.connect(albert.signer).supply(baseToken.address, supplyAmount)).wait();

    expect(await baseToken.balanceOf(albert.address)).to.be.lessThan(erc20BalanceBefore);
    expect(await comet.balanceOf(albert.address)).to.be.greaterThan(cometBalanceBefore);

    return supplyTx;
  }
);

scenario(
  'Comet#supplyTo > base > base token can be supplied to another account',
  {
    filter: async (ctx: CometContext) => {
      const pauses = await getPausesState(ctx);
      return !pauses.supply && !pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert, betty } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());
    const supplyAmount = await healthySupplyBaseAmount(context);

    await context.sourceTokens(supplyAmount, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    const erc20BalanceBefore = await baseToken.balanceOf(albert.address);
    const cometBalanceBefore = await comet.balanceOf(betty.address);

    const supplyTx = await (await comet.connect(albert.signer).supplyTo(betty.address, baseToken.address, supplyAmount)).wait();

    expect(await baseToken.balanceOf(albert.address)).to.be.lessThan(erc20BalanceBefore);
    expect(await comet.balanceOf(betty.address)).to.be.greaterThan(cometBalanceBefore);

    return supplyTx;
  }
);

scenario(
  'Comet#supplyFrom > base > allowed manager can supply base token from the owner to another account',
  {
    filter: async (ctx: CometContext) => {
      const pauses = await getPausesState(ctx);
      return !pauses.supply && !pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert, betty } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());
    const supplyAmount = await healthySupplyBaseAmount(context);

    await context.sourceTokens(supplyAmount, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);
    await comet.connect(albert.signer).allow(betty.address, true);

    const erc20BalanceBefore = await baseToken.balanceOf(albert.address);
    const cometBalanceBefore = await comet.balanceOf(betty.address);

    const supplyTx = await (
      await comet.connect(betty.signer).supplyFrom(albert.address, betty.address, baseToken.address, supplyAmount)
    ).wait();

    expect(await baseToken.balanceOf(albert.address)).to.be.lessThan(erc20BalanceBefore);
    expect(await comet.balanceOf(betty.address)).to.be.greaterThan(cometBalanceBefore);

    return supplyTx;
  }
);

scenario(
  'Comet#supply > base > supply is paused, revert when supply',
  {
    filter: async (ctx: CometContext) => (await getPausesState(ctx)).supply,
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
  'Comet#supplyTo > base > supply is paused, revert when supply to another account',
  {
    filter: async (ctx: CometContext) => (await getPausesState(ctx)).supply,
  },
  async ({ comet, actors }, context) => {
    const { albert, betty } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());

    await context.sourceTokens(1n, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    await expect(
      comet.connect(albert.signer).supplyTo(betty.address, baseToken.address, 1n)
    ).to.be.revertedWithCustomError(comet, 'Paused');
  }
);

scenario(
  'Comet#supplyFrom > base > supply is paused, revert when allowed manager supplies from the owner',
  {
    filter: async (ctx: CometContext) => (await getPausesState(ctx)).supply,
  },
  async ({ comet, actors }, context) => {
    const { albert, betty } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());

    await context.sourceTokens(1n, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);
    await comet.connect(albert.signer).allow(betty.address, true);

    await expect(
      comet.connect(betty.signer).supplyFrom(albert.address, betty.address, baseToken.address, 1n)
    ).to.be.revertedWithCustomError(comet, 'Paused');
  }
);

scenario(
  'Comet#supply > base > base supply is paused, revert when supply',
  {
    filter: async (ctx: CometContext) => {
      const pauses = await getPausesState(ctx);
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

scenario(
  'Comet#supplyTo > base > base supply is paused, revert when supply to another account',
  {
    filter: async (ctx: CometContext) => {
      const pauses = await getPausesState(ctx);
      return !pauses.supply && pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert, betty } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());

    await context.sourceTokens(1n, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);

    await expect(
      comet.connect(albert.signer).supplyTo(betty.address, baseToken.address, 1n)
    ).to.be.revertedWithCustomError(comet, 'BaseSupplyPaused');
  }
);

scenario(
  'Comet#supplyFrom > base > base supply is paused, revert when allowed manager supplies from the owner',
  {
    filter: async (ctx: CometContext) => {
      const pauses = await getPausesState(ctx);
      return !pauses.supply && pauses.baseSupply;
    },
  },
  async ({ comet, actors }, context) => {
    const { albert, betty } = actors;
    const baseToken = context.getAssetByAddress(await comet.baseToken());

    await context.sourceTokens(1n, baseToken, albert.address);
    await baseToken.approve(albert, comet.address);
    await comet.connect(albert.signer).allow(betty.address, true);

    await expect(
      comet.connect(betty.signer).supplyFrom(albert.address, betty.address, baseToken.address, 1n)
    ).to.be.revertedWithCustomError(comet, 'BaseSupplyPaused');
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
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        const { asset } = await comet.getAssetInfo(offset);
        const [pauses, collateralPauses, supplyState] = await Promise.all([
          getPausesState(ctx),
          getCollateralPausesState(ctx, asset),
          getCollateralSupplyState(ctx, asset),
        ]);
        return (
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateralPauses.supply &&
          supplyState.capRoom > 0n &&
          supplyState.capRoom >= supplyState.healthySupplyAmount
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
      const { healthySupplyAmount } = await getCollateralSupplyState(context, asset);
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(healthySupplyAmount, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      const erc20BalanceBefore = await collateral.balanceOf(albert.address);
      const cometBalanceBefore = await comet.collateralBalanceOf(albert.address, asset);

      const supplyTx = await (await comet.connect(albert.signer).supply(asset, healthySupplyAmount)).wait();

      expect(await collateral.balanceOf(albert.address)).to.be.lessThan(erc20BalanceBefore);
      expect(await comet.collateralBalanceOf(albert.address, asset)).to.be.greaterThan(cometBalanceBefore);

      return supplyTx;
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply cap is almost reached, user can fill the rest of the cap`,
    {
      filter: async (ctx: CometContext) => {
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        const { asset } = await comet.getAssetInfo(offset);
        const [pauses, collateralPauses, supplyState] = await Promise.all([
          getPausesState(ctx),
          getCollateralPausesState(ctx, asset),
          getCollateralSupplyState(ctx, asset),
        ]);
        return (
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateralPauses.supply &&
          supplyState.capRoom > 0n &&
          supplyState.capRoom < supplyState.healthySupplyAmount
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
      const { capRoom, supplyCap } = await getCollateralSupplyState(context, asset);
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(capRoom, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      const supplyTx = await (await comet.connect(albert.signer).supply(asset, capRoom)).wait();

      expect((await comet.totalsCollateral(asset)).totalSupplyAsset).to.equal(supplyCap);

      return supplyTx;
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply cap is 0, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        const { asset } = await comet.getAssetInfo(offset);
        const [pauses, collateralPauses, supplyState] = await Promise.all([
          getPausesState(ctx),
          getCollateralPausesState(ctx, asset),
          getCollateralSupplyState(ctx, asset),
        ]);
        return (
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateralPauses.supply &&
          supplyState.supplyCap === 0n
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
      const collateral = context.getAssetByAddress(asset);

      // Comet takes the tokens before it checks the cap, so the user needs them
      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(comet, 'SupplyCapExceeded');
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply cap is full, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        const { asset } = await comet.getAssetInfo(offset);
        const [pauses, collateralPauses, supplyState] = await Promise.all([
          getPausesState(ctx),
          getCollateralPausesState(ctx, asset),
          getCollateralSupplyState(ctx, asset),
        ]);
        return (
          !pauses.supply &&
          !pauses.collateralSupply &&
          !collateralPauses.supply &&
          supplyState.supplyCap > 0n &&
          supplyState.capRoom === 0n
        );
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
      const collateral = context.getAssetByAddress(asset);

      // Comet takes the tokens before it checks the cap, so the user needs them
      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(comet, 'SupplyCapExceeded');
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > supply is paused, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        return (await getPausesState(ctx)).supply;
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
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
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        const pauses = await getPausesState(ctx);
        return !pauses.supply && pauses.collateralSupply;
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n)).to.be.revertedWithCustomError(comet, 'CollateralSupplyPaused');
    }
  );

  scenario(
    `Comet#supply > collateral ${offset} > collateral asset supply is paused, revert when supply`,
    {
      filter: async (ctx: CometContext) => {
        const comet = await ctx.getComet();
        if (offset >= (await comet.numAssets())) return false;

        const { asset } = await comet.getAssetInfo(offset);
        const [pauses, collateralPauses] = await Promise.all([getPausesState(ctx), getCollateralPausesState(ctx, asset)]);
        return !pauses.supply && !pauses.collateralSupply && collateralPauses.supply;
      },
    },
    async ({ comet, actors }, context) => {
      const { albert } = actors;
      const { asset } = await comet.getAssetInfo(offset);
      const collateral = context.getAssetByAddress(asset);

      await context.sourceTokens(1n, collateral, albert.address);
      await collateral.approve(albert, comet.address);

      await expect(comet.connect(albert.signer).supply(asset, 1n))
        .to.be.revertedWithCustomError(comet, 'CollateralAssetSupplyPaused')
        .withArgs(offset);
    }
  );
}
