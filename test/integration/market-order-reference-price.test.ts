import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { time } from '@openzeppelin/test-helpers';
import { expect } from 'chai';
import { BigNumber, ContractTransaction } from 'ethers';
import { ethers } from 'hardhat';

import { Side } from '../../utils/constants';
import { hexETH, hexWFIL } from '../../utils/strings';
import { deployContracts } from '../common/deployment';

describe('Integration Test: Market orders without a reference price', () => {
  const amount = ethers.utils.parseEther('100');
  const extremeUnitPrice = 100;
  const overrides = { gasLimit: 3_000_000, gasPrice: 10_000_000_000 };

  const setup = async (openingDelay = 0) => {
    const [owner, borrower, lender, otherLender, otherBorrower] =
      await ethers.getSigners();
    const {
      genesisDate,
      tokenVault,
      lendingMarketController: controller,
      lendingMarketReader,
      wFILToken,
    } = await deployContracts();

    await tokenVault.updateCurrency(hexETH, true);

    if (openingDelay === 0) {
      await controller.createOrderBook(hexWFIL, genesisDate, genesisDate);
    } else {
      const { timestamp } = await ethers.provider.getBlock('latest');
      const openingDate = timestamp + openingDelay;
      await controller.createOrderBook(
        hexWFIL,
        openingDate,
        openingDate - 604800,
      );
    }

    const [maturity] = await controller.getMaturities(hexWFIL);

    for (const user of [borrower, otherBorrower]) {
      const value = ethers.utils.parseEther('100');
      await tokenVault.connect(user).deposit(hexETH, value, { value });
    }

    for (const user of [lender, otherLender]) {
      await wFILToken.connect(owner).transfer(user.address, amount.mul(4));
      await wFILToken.connect(user).approve(tokenVault.address, amount.mul(4));
      await tokenVault.connect(user).deposit(hexWFIL, amount.mul(4));
    }

    const order = (
      user: SignerWithAddress,
      side: number,
      unitPrice: BigNumber | number,
      orderAmount = amount,
    ) =>
      controller
        .connect(user)
        .executeOrder(
          hexWFIL,
          maturity,
          side,
          orderAmount,
          unitPrice,
          overrides,
        );

    const range = () => controller.getOrderUnitPriceRange(hexWFIL, maturity);

    const estimate = async (user: SignerWithAddress, side: number) => {
      const common = {
        ccy: hexWFIL,
        maturity,
        user: user.address,
        side,
        additionalDepositAmount: 0,
        ignoreBorrowedAmount: false,
      };
      return Promise.all([
        controller.getOrderEstimation({ ...common, amount, unitPrice: 0 }),
        controller.getOrderEstimationFromFV({ ...common, amountInFV: amount }),
      ]);
    };

    return {
      owner,
      borrower,
      lender,
      otherLender,
      otherBorrower,
      controller,
      lendingMarketReader,
      maturity,
      order,
      range,
      estimate,
    };
  };

  // Use equal gas prices so Hardhat mines these transactions in submission order.
  const mineTogether = async (
    ...submit: Array<() => Promise<ContractTransaction>>
  ) => {
    await ethers.provider.send('evm_setAutomine', [false]);

    try {
      const transactions: ContractTransaction[] = [];

      for (const send of submit) {
        transactions.push(await send());
      }

      await ethers.provider.send('evm_mine', []);

      const receipts = await Promise.all(
        transactions.map(({ hash }) =>
          ethers.provider.getTransactionReceipt(hash),
        ),
      );

      receipts.forEach((receipt) => {
        expect(receipt.blockNumber).to.equal(receipts[0].blockNumber);
      });

      return receipts.map(({ status }) => status);
    } finally {
      await ethers.provider.send('evm_setAutomine', [true]);
    }
  };

  const expectNoFill = (
    estimations: Array<{
      lastUnitPrice: BigNumber;
      filledAmount: BigNumber;
      filledAmountInFV: BigNumber;
      orderFeeInFV: BigNumber;
      placedAmount?: BigNumber;
    }>,
  ) => {
    for (const estimation of estimations) {
      expect(estimation.lastUnitPrice).to.equal(0);
      expect(estimation.filledAmount).to.equal(0);
      expect(estimation.filledAmountInFV).to.equal(0);
      expect(estimation.orderFeeInFV).to.equal(0);
      if (estimation.placedAmount !== undefined) {
        expect(estimation.placedAmount).to.equal(0);
      }
    }
  };

  it('returns no fill from both estimation APIs without a reference price', async () => {
    const f = await setup();
    const { referenceUnitPrice } = await f.range();
    for (const [user, side] of [
      [f.lender, Side.LEND],
      [f.borrower, Side.BORROW],
    ] as const) {
      expectNoFill(await f.estimate(user, side));
    }
    await f.order(f.lender, Side.LEND, referenceUnitPrice);
    await f.order(f.borrower, Side.BORROW, 10000);
    expectNoFill(await f.estimate(f.otherBorrower, Side.BORROW));
    expectNoFill(await f.estimate(f.otherLender, Side.LEND));
  });

  it('rejects market orders on both sides while the order book has no reference price', async () => {
    const f = await setup();
    const { referenceUnitPrice, isMinDebtUnitPriceReference } = await f.range();
    expect(isMinDebtUnitPriceReference).to.equal(true);

    // A resting LEND order at an extreme price is allowed (the minimum LEND price is 1).
    await f.order(f.lender, Side.LEND, extremeUnitPrice);

    await expect(f.order(f.borrower, Side.BORROW, 0)).to.be.revertedWith(
      'MarketOrderNotAllowed',
    );

    // A limit BORROW order cannot reach the extreme price either: it is bounded by the min debt unit price.
    await expect(
      f.order(f.borrower, Side.BORROW, extremeUnitPrice),
    ).to.be.revertedWith('InvalidOrderUnitPrice');

    await f.order(f.otherBorrower, Side.BORROW, referenceUnitPrice);
    await expect(f.order(f.otherLender, Side.LEND, 0)).to.be.revertedWith(
      'MarketOrderNotAllowed',
    );
  });

  it('keeps rejecting market orders in the block of the first fill and accepts them from the next block', async () => {
    const f = await setup();
    const { referenceUnitPrice } = await f.range();

    await f.order(f.otherLender, Side.LEND, extremeUnitPrice);

    const statuses = await mineTogether(
      () => f.order(f.lender, Side.LEND, referenceUnitPrice),
      () => f.order(f.borrower, Side.BORROW, referenceUnitPrice),
      () => f.order(f.otherBorrower, Side.BORROW, 0),
    );
    expect(statuses).to.deep.equal([1, 1, 0]);
    expectNoFill(await f.estimate(f.otherBorrower, Side.BORROW));

    // Views exclude the block of the latest order, so mine an empty block before reading the range.
    await ethers.provider.send('evm_mine', []);
    const range = await f.range();
    expect(range.isMinDebtUnitPriceReference).to.equal(false);
    expect(range.referenceUnitPrice).to.equal(referenceUnitPrice);

    // From the next block, a market order is accepted and bounded by the circuit breaker.
    await f.order(f.lender, Side.LEND, referenceUnitPrice);
    for (const estimation of await f.estimate(f.otherBorrower, Side.BORROW)) {
      expect(estimation.filledAmount).to.be.gt(0);
    }
    await f.order(f.otherBorrower, Side.BORROW, 0, amount.mul(2));

    const otherBorrowerPosition = await f.controller.getPosition(
      hexWFIL,
      f.maturity,
      f.otherBorrower.address,
    );
    // Filled at the reference price only: FV stays close to the amount (an extreme fill would be ~100x).
    expect(otherBorrowerPosition.futureValue.abs()).to.be.lt(amount.mul(2));

    // The resting LEND order at the extreme price is not filled.
    const otherLenderPosition = await f.controller.getPosition(
      hexWFIL,
      f.maturity,
      f.otherLender.address,
    );
    expect(otherLenderPosition.futureValue).to.equal(0);
  });

  it('rejects unwinding in the block of the first fill', async () => {
    const f = await setup();
    const { referenceUnitPrice } = await f.range();

    await f.order(f.lender, Side.LEND, referenceUnitPrice);

    // The second BORROW order rests and gives the unwind (a market LEND order) a counterparty.
    const statuses = await mineTogether(
      () => f.order(f.borrower, Side.BORROW, referenceUnitPrice),
      () => f.order(f.otherBorrower, Side.BORROW, referenceUnitPrice),
      () =>
        f.controller
          .connect(f.borrower)
          .unwindPosition(hexWFIL, f.maturity, overrides),
    );
    expect(statuses).to.deep.equal([1, 1, 0]);
    expectNoFill(await f.estimate(f.otherLender, Side.LEND));

    await expect(
      f.controller.connect(f.borrower).unwindPosition(hexWFIL, f.maturity),
    ).not.to.be.reverted;
  });

  it('accepts market orders immediately when Itayose sets an opening price', async () => {
    const f = await setup(7200);
    const preOrderRange = await f.range();
    const openingUnitPrice = preOrderRange.referenceUnitPrice;

    await f.controller
      .connect(f.borrower)
      .executePreOrder(
        hexWFIL,
        f.maturity,
        Side.BORROW,
        amount,
        openingUnitPrice,
      );
    await f.controller
      .connect(f.lender)
      .executePreOrder(
        hexWFIL,
        f.maturity,
        Side.LEND,
        amount,
        openingUnitPrice,
      );

    await time.increaseTo(
      (await ethers.provider.getBlock('latest')).timestamp + 7200,
    );
    await f.controller.executeItayoseCall(hexWFIL, f.maturity);

    const market = await f.controller
      .getLendingMarket(hexWFIL)
      .then((address) => ethers.getContractAt('LendingMarket', address));
    const orderBookId = await f.controller.getOrderBookId(hexWFIL, f.maturity);
    const reference = await market.getValuationReference(orderBookId);
    const { timestamp } = await market.getBlockUnitPriceHistory(orderBookId);
    expect(await market.getMarketUnitPrice(orderBookId)).to.equal(
      openingUnitPrice,
    );
    expect(reference.unitPrice).to.equal(openingUnitPrice);
    expect(reference.observedAt).to.equal(timestamp);

    const range = await f.range();
    expect(range.isMinDebtUnitPriceReference).to.equal(false);

    await f.order(f.otherLender, Side.LEND, openingUnitPrice);
    await expect(f.order(f.otherBorrower, Side.BORROW, 0)).not.to.be.reverted;
  });
});
