import { expect } from 'chai';
import { BigNumber, BigNumberish, ContractTransaction } from 'ethers';
import { ethers } from 'hardhat';

import { Side } from '../../utils/constants';
import { hexETH, hexWFIL } from '../../utils/strings';
import { LIQUIDATION_THRESHOLD_RATE, PCT_DIGIT } from '../common/constants';
import { wFilToETHRate } from '../common/currencies';
import { deployContracts } from '../common/deployment';

describe('Integration Test: Liquidation valuation price', () => {
  const amount = ethers.utils.parseEther('2000');
  const initialPrice = 9600;
  const movedPrice = 9800;
  const overrides = { gasLimit: 3_000_000, gasPrice: 10_000_000_000 };

  const setup = async () => {
    const [owner, borrower, lender, liquidator] = await ethers.getSigners();
    const {
      genesisDate,
      tokenVault,
      lendingMarketController: controller,
      liquidationLogic,
      currencyController,
      wFILToken,
      wFilToETHPriceFeed,
    } = await deployContracts();

    await tokenVault.updateCurrency(hexETH, true);
    await controller.createOrderBook(hexWFIL, genesisDate, genesisDate);

    const [maturity] = await controller.getMaturities(hexWFIL);
    const orderBookId = await controller.getOrderBookId(hexWFIL, maturity);
    const market = await ethers.getContractAt(
      'LendingMarket',
      await controller.getLendingMarket(hexWFIL),
    );

    for (const [user, value] of [
      [borrower, ethers.utils.parseEther('12')],
      [owner, ethers.utils.parseEther('40')],
      [liquidator, ethers.utils.parseEther('40')],
    ] as const) {
      await tokenVault.connect(user).deposit(hexETH, value, { value });
    }

    await wFILToken.transfer(lender.address, amount.mul(3));
    await wFILToken.connect(lender).approve(tokenVault.address, amount.mul(3));
    await tokenVault.connect(lender).deposit(hexWFIL, amount.mul(3));

    // A book without a reference price rejects market orders, so the first fill passes a limit price.
    const lend = (unitPrice: BigNumberish = 0) =>
      controller
        .connect(lender)
        .executeOrder(
          hexWFIL,
          maturity,
          Side.LEND,
          amount,
          unitPrice,
          overrides,
        );

    const liquidate = () =>
      controller
        .connect(liquidator)
        .executeLiquidationCall(
          hexETH,
          hexWFIL,
          maturity,
          borrower.address,
          overrides,
        );

    const liquidateStatic = () =>
      controller
        .connect(liquidator)
        .callStatic.executeLiquidationCall(
          hexETH,
          hexWFIL,
          maturity,
          borrower.address,
        );

    const expectNoLiquidationAmount = async () => {
      const expected = liquidationLogic.interface.encodeErrorResult(
        'NoLiquidationAmount',
        [borrower.address, hexETH],
      );
      await liquidateStatic().then(
        () => expect.fail('Expected liquidation to revert'),
        (error) => expect(error.data).to.equal(expected),
      );
    };

    const debtFV = async () =>
      (await controller.getPosition(hexWFIL, maturity, borrower.address))
        .futureValue as BigNumber;

    const placeBorrow = async (user: typeof borrower, unitPrice: number) =>
      controller
        .connect(user)
        .executeOrder(hexWFIL, maturity, Side.BORROW, amount, unitPrice);

    const setCoveredRatio = async (ratio: number, scale = 1) => {
      const [collateral, debt] = await tokenVault.getCollateralDetail(
        borrower.address,
        false,
      );
      const currentRate: BigNumber = await wFilToETHPriceFeed.latestAnswer();
      await wFilToETHPriceFeed.updateAnswer(
        currentRate
          .mul(collateral)
          .mul(PCT_DIGIT * scale)
          .div(debt.mul(ratio)),
      );
    };

    const liquidationEvent = async (tx: ContractTransaction) => {
      const receipt = await tx.wait();
      const event = receipt.logs.find(
        ({ topics }) =>
          topics[0] ===
          liquidationLogic.interface.getEventTopic('LiquidationExecuted'),
      );

      expect(event).not.to.equal(undefined);
      return liquidationLogic.interface.parseLog(event!).args;
    };

    return {
      owner,
      borrower,
      liquidator,
      controller,
      tokenVault,
      currencyController,
      maturity,
      liquidationLogic,
      market,
      orderBookId,
      wFilToETHPriceFeed,
      lend,
      liquidate,
      liquidateStatic,
      expectNoLiquidationAmount,
      debtFV,
      placeBorrow,
      setCoveredRatio,
      liquidationEvent,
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

      receipts.forEach((receipt, index) => {
        expect(receipt.blockNumber).to.equal(receipts[0].blockNumber);
        expect(receipt.transactionIndex).to.equal(index);
      });

      return { transactions, receipts };
    } finally {
      await ethers.provider.send('evm_setAutomine', [true]);
    }
  };

  it('limits the valuation move after a reliable fill is finalized', async () => {
    const fixture = await setup();

    await fixture.placeBorrow(fixture.borrower, initialPrice);
    const seed = await (await fixture.lend(initialPrice)).wait();
    const { timestamp: seedTime } = await ethers.provider.getBlock(
      seed.blockNumber,
    );
    expect(
      (await fixture.market.getValuationReference(fixture.orderBookId))
        .unitPrice,
    ).to.equal(0);
    await fixture.placeBorrow(fixture.owner, movedPrice);
    await fixture.setCoveredRatio(LIQUIDATION_THRESHOLD_RATE + 100);
    await fixture.expectNoLiquidationAmount();

    const observationTime = seedTime + 1800;
    await ethers.provider.send('evm_setNextBlockTimestamp', [observationTime]);
    const { receipts } = await mineTogether(fixture.lend, fixture.liquidate);

    expect(receipts[0].status).to.equal(1);
    expect(receipts[1].status).to.equal(0);
    expect(await fixture.market.getLiveUnitPrice(fixture.orderBookId)).to.equal(
      movedPrice,
    );
    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(initialPrice);
    expect(
      (await fixture.market.getValuationReference(fixture.orderBookId))
        .unitPrice,
    ).to.equal(initialPrice);

    await fixture.expectNoLiquidationAmount();

    await ethers.provider.send('evm_mine', []);

    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(movedPrice);
    const reference = await fixture.market.getValuationReference(
      fixture.orderBookId,
    );
    expect(reference.unitPrice).to.equal(initialPrice + 25);
    expect(reference.observedAt).to.equal(observationTime);
    await fixture.expectNoLiquidationAmount();

    await fixture.placeBorrow(fixture.owner, movedPrice);
    await ethers.provider.send('evm_setNextBlockTimestamp', [
      observationTime + 7200,
    ]);
    const persisted = await (await fixture.lend()).wait();
    expect(
      await fixture.market.getValuationReference(fixture.orderBookId),
    ).to.deep.equal(reference);

    await ethers.provider.send('evm_mine', []);
    const nextReference = await fixture.market.getValuationReference(
      fixture.orderBookId,
    );
    expect(nextReference.unitPrice).to.equal(initialPrice + 25 + 50);
    expect(nextReference.observedAt).to.equal(
      (await ethers.provider.getBlock(persisted.blockNumber)).timestamp,
    );
  });

  it('supports both coverage modes and defaults to conservative prices', async () => {
    const fixture = await setup();
    const { borrower, tokenVault } = fixture;

    await fixture.placeBorrow(borrower, initialPrice);
    await fixture.lend(initialPrice);
    await fixture.placeBorrow(fixture.owner, movedPrice);
    await fixture.lend();
    await ethers.provider.send('evm_mine', []);

    const [referenceCollateral, referenceUsedCollateral] =
      await tokenVault.getCollateralDetail(borrower.address, false);
    const [conservativeCollateral, conservativeUsedCollateral] =
      await tokenVault.getCollateralDetail(borrower.address, true);

    const referenceCoverage = await tokenVault['getCoverage(address,bool)'](
      borrower.address,
      false,
    );
    const conservativeCoverage = await tokenVault['getCoverage(address,bool)'](
      borrower.address,
      true,
    );
    const { coverage: estimatedCoverage } = await tokenVault.calculateCoverage(
      borrower.address,
      {
        ccy: ethers.constants.HashZero,
        workingLendOrdersAmount: 0,
        claimableAmount: 0,
        workingBorrowOrdersAmount: 0,
        debtAmount: 0,
        lentAmount: 0,
        borrowedAmount: 0,
      },
    );

    expect(referenceCoverage).to.equal(
      referenceUsedCollateral.mul(PCT_DIGIT).div(referenceCollateral),
    );
    expect(conservativeCoverage).to.equal(
      conservativeUsedCollateral.mul(PCT_DIGIT).div(conservativeCollateral),
    );
    expect(conservativeCoverage).to.be.gt(referenceCoverage);
    expect(await tokenVault['getCoverage(address)'](borrower.address)).to.equal(
      conservativeCoverage,
    );
    expect(estimatedCoverage).to.equal(conservativeCoverage);
  });

  it('can report the same reference coverage on either side of the rounded liquidation threshold', async () => {
    const fixture = await setup();
    const { borrower, tokenVault } = fixture;

    await fixture.placeBorrow(borrower, initialPrice);
    await fixture.lend(initialPrice);

    const getLiquidationAmount = async () =>
      (
        await tokenVault.getLiquidationAmount(
          borrower.address,
          hexETH,
          ethers.constants.MaxUint256,
        )
      ).liquidationAmount;
    const coverageAtThreshold = BigNumber.from(PCT_DIGIT)
      .pow(2)
      .div(LIQUIDATION_THRESHOLD_RATE);

    // 124.9975% rounds to 125.00% for liquidation, while usage truncates to 80.00%.
    await fixture.setCoveredRatio(LIQUIDATION_THRESHOLD_RATE * 4 - 1, 4);
    expect(
      await tokenVault['getCoverage(address,bool)'](borrower.address, false),
    ).to.equal(coverageAtThreshold);
    expect(await getLiquidationAmount()).to.equal(0);

    // 124.9925% rounds to 124.99% for liquidation, while usage still truncates to 80.00%.
    await fixture.setCoveredRatio(LIQUIDATION_THRESHOLD_RATE * 4 - 3, 4);
    expect(
      await tokenVault['getCoverage(address,bool)'](borrower.address, false),
    ).to.equal(coverageAtThreshold);
    expect(await getLiquidationAmount()).to.be.gt(0);
  });

  it('keeps the liquidation amount and transferred FV unchanged when the live price moves', async () => {
    const fixture = await setup();

    await fixture.placeBorrow(fixture.borrower, initialPrice);
    await fixture.lend(initialPrice);
    await fixture.placeBorrow(fixture.owner, movedPrice);
    await fixture.setCoveredRatio(LIQUIDATION_THRESHOLD_RATE - 100);

    const debtBefore = await fixture.debtFV();
    const snapshot = await ethers.provider.send('evm_snapshot', []);
    const baseline = await fixture.liquidationEvent(await fixture.liquidate());
    const baselineTransferredFV = (await fixture.debtFV()).sub(debtBefore);

    expect(baselineTransferredFV).to.be.gt(0);
    expect(await ethers.provider.send('evm_revert', [snapshot])).to.equal(true);

    const { transactions, receipts } = await mineTogether(
      fixture.lend,
      fixture.liquidate,
    );

    expect(receipts.map(({ status }) => status)).to.deep.equal([1, 1]);
    expect(await fixture.market.getLiveUnitPrice(fixture.orderBookId)).to.equal(
      movedPrice,
    );
    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(initialPrice);
    expect(await fixture.liquidationEvent(transactions[1])).to.deep.equal(
      baseline,
    );
    expect((await fixture.debtFV()).sub(debtBefore)).to.equal(
      baselineTransferredFV,
    );
  });

  it('uses the first reliable price immediately on an unpriced book', async () => {
    const fixture = await setup();
    await fixture.placeBorrow(fixture.borrower, initialPrice);

    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(0);

    const { transactions, receipts } = await mineTogether(
      () => fixture.lend(initialPrice),
      () =>
        fixture.wFilToETHPriceFeed.updateAnswer(
          wFilToETHRate.mul(3).div(2),
          overrides,
        ),
      fixture.liquidate,
    );

    expect(receipts.map(({ status }) => status)).to.deep.equal([1, 1, 1]);
    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(initialPrice);

    await fixture.liquidationEvent(transactions[2]);
  });

  it('intentionally rejects a marginally collateralized liquidator after a current-block debt price increase', async () => {
    const fixture = await setup();
    await fixture.placeBorrow(fixture.borrower, initialPrice);
    await fixture.lend(initialPrice);
    await fixture.placeBorrow(fixture.owner, movedPrice);
    await fixture.setCoveredRatio(LIQUIDATION_THRESHOLD_RATE - 100);

    // Measure the collateral received and debt assumed without a live price gap.
    const initialDeposit = await fixture.tokenVault.getDepositAmount(
      fixture.liquidator.address,
      hexETH,
    );
    const [collateralBefore] = await fixture.tokenVault.getCollateralDetail(
      fixture.liquidator.address,
      false,
    );
    const measurementSnapshot = await ethers.provider.send('evm_snapshot', []);
    await fixture.liquidationEvent(await fixture.liquidate());
    const [collateralAfter, debtAfter] =
      await fixture.tokenVault.getCollateralDetail(
        fixture.liquidator.address,
        false,
      );
    const receivedCollateral = collateralAfter.sub(collateralBefore);
    const threshold = await fixture.tokenVault.getLiquidationThresholdRate();
    const requiredCollateral = debtAfter.mul(threshold).div(PCT_DIGIT);
    // A 1% margin covers valuation pricing but not the 9600 -> 9800 live price increase.
    const remainingDepositInBase = requiredCollateral
      .add(requiredCollateral.div(100))
      .sub(receivedCollateral);
    expect(remainingDepositInBase).to.be.gt(0);
    expect(
      await ethers.provider.send('evm_revert', [measurementSnapshot]),
    ).to.equal(true);
    const remainingDeposit = await fixture.currencyController[
      'convertFromBaseCurrency(bytes32,uint256)'
    ](hexETH, remainingDepositInBase);
    await fixture.tokenVault
      .connect(fixture.liquidator)
      .withdraw(hexETH, initialDeposit.sub(remainingDeposit));

    const tightSnapshot = await ethers.provider.send('evm_snapshot', []);
    await fixture.liquidationEvent(await fixture.liquidate());
    const [tightCollateral, tightDebt] =
      await fixture.tokenVault.getCollateralDetail(
        fixture.liquidator.address,
        false,
      );
    expect(tightCollateral.mul(PCT_DIGIT)).to.be.gte(tightDebt.mul(threshold));
    expect(tightCollateral.mul(PCT_DIGIT).mul(initialPrice)).to.be.lt(
      tightDebt.mul(threshold).mul(movedPrice),
    );
    expect(
      (
        await fixture.tokenVault.isCovered(fixture.liquidator.address, hexETH)
      )[0],
    ).to.equal(true);
    expect(await ethers.provider.send('evm_revert', [tightSnapshot])).to.equal(
      true,
    );

    const balances = async () => {
      const borrowerPosition = await fixture.controller.getPosition(
        hexWFIL,
        fixture.maturity,
        fixture.borrower.address,
      );
      const liquidatorPosition = await fixture.controller.getPosition(
        hexWFIL,
        fixture.maturity,
        fixture.liquidator.address,
      );
      return [
        borrowerPosition.futureValue,
        liquidatorPosition.futureValue,
        await fixture.tokenVault.getDepositAmount(
          fixture.borrower.address,
          hexETH,
        ),
        await fixture.tokenVault.getDepositAmount(
          fixture.liquidator.address,
          hexETH,
        ),
      ];
    };
    const balancesBefore = await balances();
    const priceMoveSnapshot = await ethers.provider.send('evm_snapshot', []);
    const { receipts } = await mineTogether(fixture.lend, fixture.liquidate);
    expect(receipts.map(({ status }) => status)).to.deep.equal([1, 0]);
    expect(await fixture.market.getLiveUnitPrice(fixture.orderBookId)).to.equal(
      movedPrice,
    );
    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(initialPrice);
    await fixture.liquidateStatic().then(
      () =>
        expect.fail(
          'Expected the liquidator coverage check to reject liquidation',
        ),
      (error) =>
        expect(error.data).to.equal(
          fixture.liquidationLogic.interface.encodeErrorResult(
            'InvalidLiquidation',
            [],
          ),
        ),
    );
    expect(await balances()).to.deep.equal(balancesBefore);
    expect(receipts[1].logs).to.have.length(0);

    // The price gap is acceptable if the liquidator supplies enough collateral.
    expect(
      await ethers.provider.send('evm_revert', [priceMoveSnapshot]),
    ).to.equal(true);
    const additionalCollateral = ethers.utils.parseEther('1');
    await fixture.tokenVault
      .connect(fixture.liquidator)
      .deposit(hexETH, additionalCollateral, { value: additionalCollateral });
    const fundedResult = await mineTogether(fixture.lend, fixture.liquidate);
    expect(fundedResult.receipts.map(({ status }) => status)).to.deep.equal([
      1, 1,
    ]);
    expect(
      await fixture.market.getMarketUnitPrice(fixture.orderBookId),
    ).to.equal(initialPrice);
    await fixture.liquidationEvent(fundedResult.transactions[1]);
  });
});
